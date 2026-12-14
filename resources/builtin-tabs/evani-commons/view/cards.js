/* Evani.commons 1.5.128 (the clean rebuild's step T-1): the column cards, drawn from state().
   A card is a reading of three records and nothing else: the column's record, its block's record and the gate.
   - Its status line is `column.line`: the log's newest sentence for that column, written by the code that did the
     thing (DESIGN 2.5). This file never words a status itself.
   - The pill, the round, the scores, the two seats, the note and the flags are each a plain look-up in a record.
   The card keeps the Workshop's look (workshop.css: .col > .wscard and its rows).
   1.5.131: when the owner's Submit has nothing it may send, the card says why and what happens next, in Evani.App's
   own words (`column.submit.words`), on a line of its own.
   1.5.141: the old card's detail is back (the owner, 2026-11-24: "you took away too much detail here and we miss images
   and review history etc.."), read from the column's own records (`column.history`, `column.target`: the ledger's rounds,
   reviews and verdicts, src/main/commons/history.ts):
   - the pictures row: Target (the reference its run is scored against) and Latest result · round N, each a picture kept
     by its hash (evani.commons.file, read when the card comes into view); a click opens it larger (hd.js). A mechanic
     (code) column shows its latest code review there instead: the score, the checks and the findings.
   - the round line says the latest score and its round; Goal and the review passes; Designer and Reviewer name the model;
     the Evani.app line says the live version and this PC's;
   - History: every round with its pictures, its score and the five categories, the reviewer, the verdict, what was
     wrong and the fix list (a mechanic: findings by file and line, the checks, the automatic run); a round of the old
     flow as the old board kept it;
   - Details: the target picture, its prompt, and the block's versions.
   Left out, as they ran the old flow: the old card's Settings pickers (the column's settings line says them), Add your
   own note, Remind and Send review now, Publishing (Evani.App packs and sends by itself) and Pin to chat.
   Opening History, Details or a picture reads and sends nothing else.
   1.5.151 (the owner, 2026-11-25: "It's not very easy to see which ones are handed in. And we're creating a lot of junk in
   this view. Like, once that done, we need to be able to. See that they're done in the log, and they should remove
   themselves as columns, but if I pick the log, maybe that opens them up in the tree."):
   - a finished column (CF.finishedOf: its run is over and its round is live on Evani.app, or it has nothing more to send)
     leaves the Columns row by itself and is listed in the Done log above the Log, newest first: its block and style,
     its final score, when it was approved or finished, and its Reference and Latest pictures (REPO-44). Nothing is sent
     or removed for it: its record, rounds and pictures stay in the ledger, as they were.
   - a Done entry opens its block in the Tree (CF.openInTree, view/tree.js), selected, with its details; its Run again
     (1.5.159) sets the column up as a draft in the Workshop, and that draft's Go is the only way a finished column comes
     back into the row.
   - every card in the row says its state at a glance (CF.stateOf): at work, with its reviewer, handed in and waiting
     for approval, blocked, stopped, waiting, ready to submit or not started, as a coloured badge and edge.
   1.5.153: a column added from a draft card names the Designer's and the Reviewer's chosen models on their rows.
   1.5.161: the rows say the model the next round runs on as soon as it is saved ("Opus 5.5 → next: Fable 5.2" while the
   last round's helper was another), and the header names each seat's model in words (CF.seatModels, CF.settingsWords).
   1.5.176 (the owner, 2026-11-28: research is a must, TOOL-41): the card says the research its Designer did,
   "Researched: N sources" (`column.research.line`), and that button opens the list: each source's name, its address and
   what was learned, in plain words. While the round at work owes research and has handed none in, it says why on its own
   line ("Research needed: the last round improved by only 4 points"). A link opens outside the tab; nothing is sent.
   1.5.199 (the owner, 2026-12-07, Evani.Dev: "67.8 is better than 58.5", "Yes, the higher total wins", and "make it obvious
   when I'm the reviewer of where it differentiates by showing me the spy-the-graph comparison"): a Done entry's big number
   is this round's own score, labelled "this round", with "Live on Evani.app: N/100" on a line of its own (before, the live
   score stood there as the "final score"); a Withheld badge says whether the round scored lower than, the same as or
   higher than Evani.app's version; and a card or Done entry whose round and live version both have their five category
   scores draws the two as a spider chart (radar.js opts.worse): this round dashed, Evani.app's version solid, every area
   where the round is lower marked ▼ with both numbers, and a line naming those areas (never colour alone). Display only. */
(function () {
  "use strict";
  const CF = window.CF, el = CF.el;

  // The pill: the first of these the record says. [colour class of workshop.css, word]
  const STEP = { idle: ["", "Not started"], check_online: ["run", "Checking Evani.app"], build: ["run", "Building"], review: ["run", "In review"], fold: ["run", "Folding in"], pack: ["run", "Packing"], send: ["run", "Sending"], done: ["done", "Done"] };
  const WAIT = { busy: "Waiting: helpers are busy", usage: "Waiting: usage limit", queue: "Waiting for a place", offline: "Waiting: offline", server: "Waiting: Evani.app is busy", blocks: "Waiting for its blocks", held: "Held", claim: "Waiting: in work elsewhere" };
  CF.pillOf = function (c) {
    if (c.blocked) return ["bad", "Blocked"];
    if (c.stop) return ["max", "Stopped"];
    if (c.wait) return [c.wait.reason === "held" ? "max" : "wait", WAIT[c.wait.reason] || "Waiting"];
    return STEP[c.step] || ["", String(c.step || "")];
  };
  const SEAT = { none: ["", "Not started"], starting: ["wait", "Starting"], working: ["act", "Working"], idle: ["", "Between turns"], ended: ["ok", "Finished"] };
  const FLAG = { "missing-online": "Not on Evani.app yet", "missing-local": "Not on this PC", "local-ahead-unsent": "Better here, not sent yet", "live-ahead": "Evani.app has a newer one", "built-from-older-blocks": "Built from older blocks" };
  CF.flagWords = FLAG;
  const who = by => (by === "owner" ? "the owner" : by === "orchestrator" ? "the main chat" : by === "rule" ? "a rule" : by === "machine" ? "Evani.App" : String(by || "").replace(/^helper:/, "helper "));
  CF.who = who;
  // 1.5.161 (the owner, 2026-11-26: "score out of 100 should be standard,"): every score reads N/100, through the tab's
  // one helper (score100.js); a score kept out of 5 (a code review, an older round) is shown ×20. Display only.
  const S100 = () => window.EvaniScore100;
  const score = s => S100().score(s, "no score");
  CF.score = score;
  const fmt = n => String(Math.round(n * 10) / 10);
  // A round's score: its total out of 100, or an older review's (or a code review's) stars, shown out of 100.
  const scoreOf = r => (!r ? null : r.review && (typeof r.review.total === "number" || typeof r.review.stars === "number") ? r.review : r.legacy && r.legacy.score ? r.legacy.score : null);
  const scoreWords = s => S100().score(s, "");
  // A model as Evani.App records it ("opus@5.5") in the old card's words ("Opus 5.5").
  const model = m => { const s = String(m || "").trim(); if (!s) return ""; const at = s.indexOf("@"), f = at < 0 ? s : s.slice(0, at); return f.charAt(0).toUpperCase() + f.slice(1) + (at < 0 ? "" : " " + s.slice(at + 1)); };
  CF.modelName = model;
  // 1.5.161 (the owner's column 120, 2026-11-26: the header named Fable 5.2 while both rows still said Opus 5.5): each
  // seat's model words. `now` is the model that made (Designer) or scored (Reviewer) the column's latest round; `next` is
  // the one its next round runs on, from the column's saved settings (the Reviewer's own, else the Designer's). When they
  // differ: "Opus 5.5 → next: Fable 5.2". A seat at work on the current round is already on its saved model, so it shows
  // that one alone.
  const sameModel = (a, b) => { const x = String(a || "").toLowerCase().split("@"), y = String(b || "").toLowerCase().split("@"); return !!x[0] && x[0] === y[0] && (!x[1] || !y[1] || x[1] === y[1]); };
  CF.seatModels = function (c) {
    const h = (c && c.history) || [], s = c && c.settings;
    const newest = f => { for (let i = h.length - 1; i >= 0; i--) { const m = f(h[i]); if (m) return { m, r: h[i] }; } return null; };
    // A seat has the current round when its helper is at work on it, or seated between turns of it (its column on that
    // seat's own step: build for the Designer, review for the Reviewer). 27 Nov 2026, Evani.Dev column 143: round 11's Fable
    // Designer had started, and between its turns the row still said "Opus 5.5 → next: Fable 5.2".
    const STEP_OF = { author: "build", reviewer: "review" };
    const one = (role, last, next) => {
      const seat = c && c.seats && c.seats[role], busy = !!seat && (seat.state === "starting" || seat.state === "working");
      const between = !!seat && !!seat.agent && seat.state === "idle" && c.step === STEP_OF[role];
      const onCurrent = (busy || between) && !!c.round && !(last && last.r.round === c.round);
      const now = last ? last.m : "";
      const words = !next ? model(now) : !now || onCurrent ? model(next) : sameModel(now, next) ? model(now.length >= next.length ? now : next) : model(now) + " → next: " + model(next);
      return { now, next: next || "", changes: !!next && !!now && !onCurrent && !sameModel(now, next), words };
    };
    return {
      author: one("author", newest(r => r.author), s ? s.model : ""),
      reviewer: one("reviewer", newest(r => r.review && r.review.model), s ? s.reviewer_model || s.model : "")
    };
  };
  // The header's words for the column's saved settings: which model each seat runs on, the effort and the rounds a Go.
  CF.settingsWords = function (st) {
    if (!st) return "";
    const rv = st.reviewer_model || st.model;
    const who = sameModel(st.model, rv) ? "Designer and Reviewer " + model(st.model) : "Designer " + model(st.model) + ", Reviewer " + model(rv);
    return who + " · " + st.effort + ", " + st.max_rounds + " round" + (st.max_rounds === 1 ? "" : "s") + " a Go";
  };
  const CATS = [["silhouette", "Silhouette"], ["structure", "Structure"], ["material", "Material"], ["colour", "Colour"], ["lighting", "Lighting"]];
  const isCode = c => /@code$/.test(String(c.block || "")) || (c.history || []).some(r => r.run || (r.review && r.review.code));

  /* ---------- 1.5.151: finished or not, and the state a card shows at a glance (plain look-ups in the records) ---------- */
  const RUN_STEPS = ["check_online", "build", "review", "fold", "pack", "send"];
  const busySeat = c => ["author", "reviewer"].some(k => { const st = c.seats && c.seats[k] && c.seats[k].state; return st === "starting" || st === "working"; });
  // The column's own round: the one its record names, else its newest.
  const roundOf = c => { const h = c.history || []; return h.find(r => c.round && r.round === c.round) || h[h.length - 1] || null; };
  // A finished column, or null. Finished: its run is over (Done, or a round that went live while it rested), no helper is
  // at its turn, nothing stops, blocks or waits on it, and either its round is live on Evani.app (approved) or Evani.App
  // says Submit has nothing more to send (`submit.can` false) and no round waits for approval. A round handed in and
  // waiting for the owner's approval stays in the row: it isn't finished yet.
  CF.finishedOf = function (c) {
    if (!c || c.blocked || c.stop || c.wait || busySeat(c)) return null;
    if (c.step !== "done" && c.step !== "idle") return null;
    const r = roundOf(c), send = r && r.send ? r.send.state : "";
    // 2 Dec 2026 (the owner: rejected items "just need to go into the log … put as rejected rather than blocked, and they
    // should clear after like 24 hours. We don't want to keep a list of rejected stuff"): a round he rejected on Evani.app is
    // one "Rejected" line in the Done log for a day (Evani.App's `rejected.at`), with Run again; never in Blocked and never a
    // "needs you". After the day Evani.App marks it `expired` and the column rests as finished, not sent (below).
    const rj = CF.rejectedOf(c);
    if (rj) return { kind: "rejected", round: r, at: rj.at || c.touched || "", words: rj.words };
    if (send === "live") return { kind: "live", round: r, at: (r.send && r.send.at) || c.touched || "" };
    // 1.5.172: its rejection dismissed by the owner, and still resting on that round: finished, calmly (never Blocked).
    const dm = CF.dismissedOf(c);
    if (dm && (!r || r.n === dm.round)) return { kind: "dismissed", round: r, at: dm.at || c.touched || "" };
    if (c.step !== "done" || send === "held" || !(c.submit && c.submit.can === false)) return null;
    const kept = isCode(c) && r && r.verdict && r.verdict.trusted && r.verdict.beats_base;
    return { kind: kept ? "kept" : "unsent", round: r, at: c.touched || "" };
  };
  // 1.5.166 (2026-11-26, Evani.Dev columns 84, 85 and 119: Handed in listed rounds the owner had already approved or
  // rejected). Where the column's sent round stands on Evani.app: the status's `handin` (src/shared/commonsHandin.ts),
  // which Evani.App asks Evani.app about every 2 minutes while a round waits (src/main/commons/sync.ts checkHeld):
  //   pending       Evani.app confirmed it waits in its approval queue: the only state shown as Handed in;
  //   stale         waiting when Evani.app last answered, but it couldn't be asked since; checking: Evani.app is still
  //                 checking it before it goes to approval: both wait (Queue / Waiting) with their words;
  //   approved      live (Done); rejected: turned down (fix/commons-reject-meaning says how it shows);
  //   not-received  Evani.app has no hand-in of it: Blocked.
  // A round's local "held" alone, or the block's own hand-in mark, is never taken as confirmed.
  CF.HANDED_WORDS = "Handed in: waiting for Evani.app approval";
  // The owner's Reject on Evani.app, as the status says it (src/main/commons/index.ts `rejected`: only his Reject, never a
  // refusal by the website's checks), while the column rests: { round, why, words } or null.
  // 1.5.172: a rejection the owner dismissed (the status's `rejected.dismissed`) is not one any more: CF.dismissedOf.
  CF.rejectedOf = function (c) {
    const x = c && c.rejected;
    if (!x || typeof x !== "object" || x.dismissed || x.expired || RUN_STEPS.includes(c.step) || busySeat(c)) return null;
    return { round: x.round, why: String(x.why || ""), words: String(x.words || ("Rejected: " + (x.why || "no reason was given"))), at: String(x.at || "") };
  };
  // 1.5.172 (the owner, 2026-11-27: "if something is rejected it's fine thta we have the ability to rerun, but also be good
  // to allow it to be dismissed"): his Dismiss on a rejected card took it out of Blocked. While the column rests on that
  // round it is finished ("Rejected · dismissed" in the Done log, with Run again); its round and history stay.
  // { round, why, words, at } or null.
  CF.dismissedOf = function (c) {
    const x = c && c.rejected;
    if (!x || typeof x !== "object" || !x.dismissed || RUN_STEPS.includes(c.step) || busySeat(c)) return null;
    return { round: x.round, why: String(x.why || ""), words: String(x.words || ("Rejected: " + (x.why || "no reason was given"))), at: String(x.dismissed) };
  };
  CF.handinOf = function (c) {
    if (c && c.handin && typeof c.handin === "object" && typeof c.handin.state === "string") return c.handin;
    // An Evani.App from before 1.5.166 doesn't say what Evani.app confirmed: its held round is shown as unconfirmed.
    const r = c ? roundOf(c) : null, send = r && r.send ? r.send.state : "";
    return send === "held" ? { state: "stale", n: r.n, reason: "", checked: null, words: "Handed in: Evani.App can't confirm it with Evani.app yet (Restart & update brings it)" } : null;
  };
  // 1.5.198 (the owner, 4 Dec 2026: every round must end "submitted or not, and give the reasons"): the current round's
  // one final result, as Evani.App words it (`column.result`, src/shared/commonsResult.ts): { kind, n, label, words,
  // reasons[] }, or null while the round has none. An Evani.App from before 1.5.198 only has `column.outcome`: the same
  // badge from it, without the reasons it would add. Display only: nothing is sent or started from it.
  const RESULT_LABEL = { submitted: "Submitted", withheld: "Withheld", failed: "Failed", kept: "Kept here" };
  const RESULT_MARK = { submitted: "⇪", withheld: "✗", failed: "⛔", kept: "✓" };
  CF.resultOf = function (c) {
    const x = c && c.result;
    const sc = v => (v && typeof v === "object" ? { round: typeof v.round === "number" && isFinite(v.round) ? v.round : null, live: typeof v.live === "number" && isFinite(v.live) ? v.live : null } : null);
    if (x && typeof x === "object" && RESULT_LABEL[x.kind]) return { kind: x.kind, n: Number(x.n) || 0, label: String(x.label || RESULT_LABEL[x.kind]), words: String(x.words || ""), reasons: Array.isArray(x.reasons) ? x.reasons.map(String).filter(Boolean) : [], scores: sc(x.scores) || (c.outcome && (c.outcome.round || null) === (c.round || null) ? sc(c.outcome.scores) : null) };
    const o = c && c.outcome;
    if (!o || typeof o !== "object" || !RESULT_LABEL[o.state] || (o.round || null) !== (c.round || null)) return null;
    return { kind: o.state, n: Number(o.n) || 0, label: RESULT_LABEL[o.state], words: String(o.words || ""), reasons: Array.isArray(o.whys) ? o.whys.map(String).filter(Boolean) : [], scores: sc(o.scores) };
  };
  // 1.5.199: a Withheld badge says how the round's score stands against Evani.app's, compared to the tenth as shown (the
  // result's `scores`, src/shared/commonsResult.ts): never "lost" beside a higher number.
  CF.withheldWords = function (res) {
    const s = res && res.scores, a = s && typeof s.round === "number" ? Math.round(s.round * 10) : null, b = s && typeof s.live === "number" ? Math.round(s.live * 10) : null;
    if (a === null || b === null) return "✗ Withheld · not sent";
    return a < b ? "✗ Withheld · lower than Evani.app" : a === b ? "✗ Withheld · same score as Evani.app" : "✗ Withheld · higher, held for a reason";
  };
  // The badge's own words: "⇪ Submitted · round 3".
  CF.resultWords = res => RESULT_MARK[res.kind] + " " + res.label + (res.n > 0 ? " · round " + res.n : "");
  // The result row: the badge, its line and its reasons (one per line), shown wrapped at every width. `noLine`:
  // the card already says the result's line in its own words (a Blocked item's reason), so only the badge and reasons.
  // 1.5.205 (the owner, 8 Dec 2026, on a Withheld box with a long "What lost" list: "this box is too long and needs a more
  // link to expand it as intially it is taking up more space than needed, it really only needs first 6 lines"): the box
  // shows its first 6 rendered lines and a "More" button that opens it in place ("Less" closes it). The whole text stays in
  // the page (clipped, never removed), the button sits under it, and a box of 6 lines or fewer has no button. `key` (the
  // column) and the round say which card it is: its open state is kept until the tab reloads, so a redraw of the card keeps
  // an opened box open and a closed one closed.
  const RESULT_LINES = 6;
  const MORE_OPEN = new Set(), MORE_CUT = new Map(); // "column|round" of the opened boxes; its last measured cut, for a redraw
  let moreSeq = 0, moreRO = null;
  const moreKey = (res, key) => (key ? String(key) : "") + "|" + (res.kind || "") + "|" + (res.n || 0);
  // The rendered lines of the box's text: [{ top, bottom }] in the order they are drawn (one per wrapped line, every part).
  function resultLines(body) {
    const rects = [];
    const w = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t; t = w.nextNode()) {
      if (!/\S/.test(t.nodeValue)) continue;
      const r = document.createRange();
      r.selectNodeContents(t);
      for (const q of r.getClientRects()) if (q.height > 0 && q.width > 0) rects.push({ top: q.top, bottom: q.bottom });
    }
    rects.sort((a, b) => a.top - b.top);
    const lines = [];
    for (const q of rects) {
      const l = lines[lines.length - 1];
      if (l && q.top < l.bottom - 1) { l.bottom = Math.max(l.bottom, q.bottom); l.top = Math.min(l.top, q.top); } else lines.push({ top: q.top, bottom: q.bottom });
    }
    return lines;
  }
  function resultFit(box) {
    const body = box._cfBody, btn = box._cfMore;
    if (!body || !body.isConnected || !body.clientWidth) return; // not drawn (a hidden tab): measured when it is
    const lines = resultLines(body), top = body.getBoundingClientRect().top;
    const long = lines.length > RESULT_LINES;
    if (long) {
      const gap = Math.max(0, Math.min(4, (lines[RESULT_LINES].top - lines[RESULT_LINES - 1].bottom) / 2));
      const cut = Math.ceil(lines[RESULT_LINES - 1].bottom - top + gap);
      body.style.setProperty("--cf-rcut", cut + "px");
      MORE_CUT.set(box._cfKey, { w: Math.round(body.clientWidth), cut });
    } else { body.style.removeProperty("--cf-rcut"); MORE_CUT.delete(box._cfKey); }
    box.setAttribute("data-cf-lines", String(lines.length));
    btn.hidden = !long;
    box.classList.toggle("cf-rlong", long);
    body.classList.toggle("cf-rcut", long && !box._cfOpen);
    if (box._cfFocus) { box._cfFocus = false; const a = document.activeElement; if (long && (!a || a === document.body)) try { btn.focus({ preventScroll: true }); } catch (e) { /* not focusable yet */ } }
  }
  function moreWatch(box) {
    if (typeof ResizeObserver !== "function") { setTimeout(() => resultFit(box), 0); return; }
    // Measured after the observer's own turn (never inside it: no "loop" notice), on the next frame or, when no frame is drawn
    // (a hidden or throttled page), after 60 ms, whichever comes first.
    const later = fn => { let done = false; const run = () => { if (!done) { done = true; fn(); } }; if (typeof requestAnimationFrame === "function") requestAnimationFrame(run); setTimeout(run, 60); };
    if (!moreRO) moreRO = new ResizeObserver(es => later(() => es.forEach(x => {
      const b = x.target._cfBox;
      if (!b) return;
      if (!x.target.isConnected) { moreRO.unobserve(x.target); return; }
      resultFit(b);
    })));
    box._cfBody._cfBox = box;
    moreRO.observe(box._cfBody);
  }
  CF.resultBox = function (res, where, noLine, key) {
    if (!res) return null;
    const words = noLine ? "" : res.words;
    const k = moreKey(res, key), open = MORE_OPEN.has(k), id = "cf-rbody-" + (++moreSeq);
    const was = document.activeElement && document.activeElement.getAttribute ? document.activeElement.getAttribute("data-cf-more") : null;
    const prev = MORE_CUT.get(k);
    const body = el("div", { class: "cf-rbody" + (open ? "" : " cf-rcut"), id },
      el("span", { class: "cf-rbadge " + res.kind, text: CF.resultWords(res) }),
      words ? el("span", { class: "cf-rwords", text: words }) : null,
      res.reasons.length ? el("ul", { class: "cf-rwhy", "aria-label": "Why" }, ...res.reasons.map(r => el("li", { text: r }))) : null);
    if (prev) body.style.setProperty("--cf-rcut", prev.cut + "px"); // the last cut of this card, so a redraw does not jump
    const btn = el("button", { type: "button", class: "cf-rmore", "data-cf-more": k, "aria-expanded": open ? "true" : "false", "aria-controls": id, hidden: true, text: open ? "Less" : "More" });
    const box = el("div", { class: "cf-result " + res.kind + (where ? " " + where : ""), "data-cf": "result", "data-cf-result": res.kind, role: "status" }, body, btn);
    box._cfBody = body; box._cfMore = btn; box._cfKey = k; box._cfOpen = open; box._cfFocus = was === k;
    // Opening and closing is the button's own: it sends nothing, and the card around it (a Done entry opens the Tree) never hears it.
    btn.addEventListener("click", e => {
      e.stopPropagation();
      const now = btn.getAttribute("aria-expanded") !== "true";
      if (now) MORE_OPEN.add(k); else MORE_OPEN.delete(k);
      box._cfOpen = now;
      btn.setAttribute("aria-expanded", now ? "true" : "false");
      btn.textContent = now ? "Less" : "More";
      body.classList.toggle("cf-rcut", !now && box.classList.contains("cf-rlong"));
    });
    btn.addEventListener("keydown", e => e.stopPropagation());
    moreWatch(box);
    return box;
  };
  // The state badge: [kind (the colour), words]. Handed in: Evani.app confirmed its round waits in its approval queue.
  CF.stateOf = function (c, s) {
    const r = roundOf(c), send = r && r.send ? r.send.state : "";
    const f = CF.finishedOf(c);
    // 1.5.198: a finished round that was not sent says why at a glance: withheld (it lost to Evani.app's version) or failed.
    const res = f && f.kind === "unsent" ? CF.resultOf(c) : null;
    if (res && res.kind === "withheld") return ["fin", CF.withheldWords(res)];
    if (res && res.kind === "failed") return ["bad", "⛔ Failed"];
    if (f) return f.kind === "live" ? ["live", "✓ Live on Evani.app"] : f.kind === "kept" ? ["live", "✓ Kept in this project"] : f.kind === "dismissed" ? ["fin", "✗ Rejected · dismissed"] : f.kind === "rejected" ? ["bad", "✗ " + f.words] : ["fin", "Finished · not sent"];
    if (c.blocked) return ["bad", "⛔ Blocked"];
    if (c.stop) return ["stop", "■ Stopped"];
    const rj = CF.rejectedOf(c);
    if (rj) return ["bad", "✗ " + rj.words];
    const hi = RUN_STEPS.includes(c.step) ? null : CF.handinOf(c);
    if (hi && hi.state === "pending") return ["hand", "⇪ Handed in · waiting for Evani.app approval"];
    if (hi && hi.state === "not-received") return ["bad", "⚠ Not received by Evani.app"];
    if (hi && (hi.state === "stale" || hi.state === "checking")) return ["wait", "… Handed in · checking with Evani.app"];
    if (c.wait) return ["wait", c.wait.reason === "held" ? "■ Held" : "… Waiting"];
    if (c.step === "review") return ["rev", "◐ With its reviewer"];
    if (RUN_STEPS.includes(c.step) || busySeat(c)) return ["run", "● At work"];
    if (send === "refused") return ["bad", "✗ Refused by Evani.app"];
    if (c.step === "done" || c.n > 0) return ["ready", c.submit && c.submit.can ? "Ready to submit" : "Resting"];
    return ["", "Not started"];
  };

  /* ---------- pictures, kept by hash: read once each when a card shows it, then drawn at once ---------- */
  const GOT = new Map(), ASK = new Map(); // hash -> the answer; hash -> the read under way
  function ask(sha) {
    if (GOT.has(sha)) return Promise.resolve(GOT.get(sha));
    if (!ASK.has(sha)) {
      const c = window.evani && window.evani.commons;
      const p = Promise.resolve(c && typeof c.file === "function" ? c.file({ sha256: sha }) : { ok: false, words: "This Evani.App can't show the pictures yet: Restart & update brings it" })
        .then(a => a, e => ({ ok: false, words: "Couldn't load (" + String((e && e.message) || e).slice(0, 80) + ")", again: true }))
        .then(a => { ASK.delete(sha); if (!(a && a.again)) { GOT.set(sha, a); if (GOT.size > 400) GOT.delete(GOT.keys().next().value); } return a; });
      ASK.set(sha, p);
    }
    return ASK.get(sha);
  }
  function put(slot, a) {
    slot.classList.remove("wsload");
    if (a && a.ok === true && a.kind === "picture" && a.url) {
      const im = el("img", { alt: slot.getAttribute("data-alt") || "", decoding: "async", src: a.url, "data-full": a.url, tabindex: "0" });
      slot.replaceChildren(im);
    } else {
      slot.classList.add("none", "rvnone", "cf-lost");
      slot.replaceChildren(el("span", { text: (a && a.words) || "Couldn't load" }));
      slot.title = (a && a.words) || "";
    }
  }
  let IO = null;
  function fill(slot) { if (slot._cfAsked) return; slot._cfAsked = true; ask(slot.getAttribute("data-cf-sha")).then(a => put(slot, a)); }
  function want(slot) {
    if (typeof IntersectionObserver !== "function") return fill(slot);
    if (!IO) IO = new IntersectionObserver(es => es.forEach(x => { if (x.isIntersecting) { IO.unobserve(x.target); fill(x.target); } }), { rootMargin: "800px" });
    IO.observe(slot);
  }
  // A picture's frame: the picture when it has been read before, else a placeholder read when it comes into view.
  function pic(sha, alt, cls, none) {
    if (!sha) return el("div", { class: "pic rvp none rvnone " + (cls || ""), title: none || "" }, el("span", { text: none || "No picture" }));
    const slot = el("div", { class: "pic rvp " + (cls || ""), "data-cf-sha": sha, "data-alt": alt });
    if (GOT.has(sha)) put(slot, GOT.get(sha));
    else { slot.classList.add("wsload"); slot.append(el("span", { class: "wsph", text: "loading…" })); want(slot); }
    return slot;
  }
  const slotOf = (label, frame) => el("div", { class: "rvslot" }, el("div", { class: "rvlab", title: label, text: label }), frame);

  // 1.5.180 (the owner, 28 Nov 2026, of column 147's card: the Reviewer row read "Opus 5.5 → next: Fable 5.2" over "Not
  // started"): each seat says what is true, in words: who made or scored the last round, and who does the next one; a seat
  // with nobody at work on a column that has rounds is "Nobody at work now", not "Not started".
  const SEAT_DID = { author: ["Built the last round", "Builds the next round"], reviewer: ["Scored the last round", "Scores the next round"] };
  function seat(role, label, s, m, rounds) {
    const st0 = SEAT[(s && s.state) || "none"] || SEAT.none;
    const st = st0 === SEAT.none && rounds ? ["", "Nobody at work now"] : st0;
    const w = SEAT_DID[role];
    const who = !m || !m.words ? [] : m.changes
      ? [el("span", { class: "cf-model", "data-cf-seat-last": "" }, w[0] + ": ", el("b", { text: model(m.now) })), el("br", {}), el("span", { class: "cf-model", "data-cf-seat-next": "" }, w[1] + ": ", el("b", { text: model(m.next) })), el("br", {})]
      : [el("span", { class: "cf-model", text: m.words }), el("br", {})];
    return el("div", { "data-cf": role }, el("dt", {}, el("i", { class: st[0] }), label), el("dd", {}, ...who, el("span", { class: "wst " + (st[0] === "act" ? "act" : st[0]), text: st[1] })));
  }
  // 1.5.180: the card opened "to decide" says the block's whole reason: never cut by the card (no line limit there), and a
  // reason an older record kept only in part ends in "…" (view/attention.js CF.wholeWords), never as if it were whole.
  const wholeOf = s => (typeof CF.wholeWords === "function" ? CF.wholeWords(s) : String(s || ""));
  function note(c) {
    // 1.5.213: the plain headline first; the engine's own words (whole) are the details under it (view/attention.js CF.blockHeadline)
    if (c.blocked) { const a = typeof CF.attentionOf === "function" ? CF.attentionOf(c) : null, raw = wholeOf(c.blocked.words); return a && a.headline ? ["bad", a.why, a.detail || raw] : ["bad", raw]; }
    if (c.stop) return ["warn", "Stopped by " + who(c.stop.by) + (c.stop.why ? ": " + c.stop.why : "") + " (" + CF.when(c.stop.at) + ")"];
    if (c.wait) return ["", c.wait.words + (c.wait.until && c.wait.reason !== "held" ? " (until " + CF.when(c.wait.until) + ")" : "")];
    return null;
  }

  /* ---------- a mechanic's code review (the card's pictures row, and each round in History) ---------- */
  function codeBox(r, small) {
    const v = r && r.review, C = v && v.code;
    if (!C) return el("div", { class: "cf-code none", "data-cf": small ? "code" : null, text: r && r.run ? "Automatic run " + (r.run.pass ? "passed" : "failed") + (r.run.why ? ": " + r.run.why : "") + " · not reviewed yet" : "No code review yet" });
    const pass = C.checks.filter(x => x.pass).length;
    const box = el("div", { class: "cf-code" + (small ? " cf-small" : ""), "data-cf": small ? "code" : null },
      el("div", { class: "wk" }, "Code review · ", el("b", { text: scoreWords(v) || "no score" }), " · " + pass + " of " + C.checks.length + " checks" + (C.capped ? " · capped" : "")),
      el("ul", { class: "cf-checks" + (small ? " cf-inline" : "") }, ...C.checks.map(x => el("li", { class: x.pass ? "ok" : "bad", title: x.note || "" }, (x.pass ? "✓ " : "✗ "), el("b", { text: x.id }), x.note ? ": " + x.note : ""))),
      el("div", { class: "wk", text: C.findings.length + (C.findings.length === 1 ? " finding" : " findings") }),
      C.findings.length ? el("ul", { class: "cf-find" }, ...C.findings.slice(0, small ? 2 : 40).map(f => el("li", { title: f.file + (f.line ? ":" + f.line : "") + " " + f.problem + (f.fix ? " · Fix: " + f.fix : "") }, el("span", { class: "mechsev " + f.severity, text: f.severity }), " ", el("code", { text: f.file + (f.line ? ":" + f.line : "") }), " " + f.problem, !small && f.fix ? el("span", { class: "small", text: " Fix: " + f.fix }) : null))) : el("div", { class: "small", text: "No findings." }),
      small && C.findings.length > 2 ? el("div", { class: "small", text: (C.findings.length - 2) + " more in History" }) : null,
      C.summary ? el("div", { class: "small cf-sum", title: C.summary, text: C.summary }) : null,
      !small && r.run ? el("div", { class: "small", text: "Automatic run " + (r.run.pass ? "passed" : "failed") + (r.run.why ? ": " + r.run.why : "") }) : null);
    return box;
  }

  /* ---------- the five categories, as bars (radar.js's colours) ---------- */
  function catsBox(cats) {
    if (!cats) return null;
    return el("ul", { class: "evrbars cf-cats" }, ...CATS.map(([id, name]) => {
      const v = Math.max(0, Math.min(20, Number(cats[id]) || 0)), bar = el("i", {});
      bar.style.width = Math.round((v / 20) * 100) + "%";
      return el("li", { "data-axis": id }, el("span", { text: name }), el("span", { class: "cf-bar" }, bar), el("b", { text: fmt(v) }));
    }));
  }

  /* ---------- 1.5.199: this round against the version live on Evani.app, as a spider chart ---------- */
  // The owner, 2026-12-07: "make it obvious when I'm the reviewer of where it differentiates by showing me the spy-the-graph
  // comparison ... and if I want to reject it, I can". The round (dashed) over Evani.app's live version (solid), every area
  // where the round is lower marked ▼ with both numbers (radar.js opts.worse; its description names them too), and a line
  // that names them. Only when both have all five category scores and the round is not the live version itself (a code
  // item never). Display only: nothing is read or sent for it.
  const catsOk = sc => !!sc && typeof sc === "object" && CATS.every(([id]) => typeof sc[id] === "number" && isFinite(sc[id]));
  let cmpSeq = 0;
  function compareChart(c, rec, r, where) {
    const R = window.EvaniRadar, live = rec && rec.live && rec.live.score, mine = r && r.review && r.review.cats;
    if (!R || typeof R.radarSVG !== "function" || !r || isCode(c) || !catsOk(mine) || !live || !catsOk(live.cats)) return null;
    if (r.send && r.send.state === "live") return null;
    const total = typeof r.review.total === "number" ? r.review.total : undefined;
    const lower = CATS.filter(([id]) => mine[id] < live.cats[id]).map(([, name]) => name.toLowerCase());
    const box = el("figure", { class: "cf-cmp" + (where ? " " + where : ""), "data-cf": "compare", "data-cf-lower": lower.join(" ") });
    const chart = el("div", { class: "cf-cmp-svg" });
    chart.innerHTML = R.radarSVG({ scores: mine, total, label: "This round (round " + r.n + ")", best: { scores: live.cats, label: "Live on Evani.app" } }, { worse: true, size: 236, id: "cmp" + (++cmpSeq) + "-" + where });
    box.append(chart, el("figcaption", { class: "cf-cmp-cap" },
      el("span", { class: "cf-cmp-key" }, el("i", { class: "k-cur", "aria-hidden": "true" }), "This round (dashed)"),
      el("span", { class: "cf-cmp-key" }, el("i", { class: "k-live", "aria-hidden": "true" }), "Live on Evani.app (solid)"),
      el("span", { class: "cf-cmp-down", "data-cf": "compare-lower", text: lower.length ? "▼ Lower than Evani.app in " + (lower.length < 2 ? lower[0] : lower.slice(0, -1).join(", ") + " and " + lower[lower.length - 1]) : "Not lower than Evani.app in any area" })));
    return box;
  }

  /* ---------- History: every round, oldest first, as the old card's timeline ---------- */
  function roundBox(c, r, target, last) {
    const s = scoreOf(r), v = r.review, L = r.legacy;
    const head = el("div", { class: "rh" }, el("b", {}, "Round " + r.n, el("span", { class: "who", text: r.author ? " · " + model(r.author) : L ? " · the old board" : "" })), el("span", { class: "sc100", text: scoreWords(s) || (r.legacy ? "never scored" : "awaiting score") }));
    const box = el("div", { class: "round" + (last ? " cur" : ""), "data-cf-round": r.n }, head);
    if (r.run || (v && v.code)) box.append(codeBox(r, false));
    else box.append(el("div", { class: "pics" }, pic(target, "Target", "rf", "No reference"), pic(r.picture, "Round " + r.n + " result", "big", L ? "The old board kept no picture of this round" : "No picture yet")));
    const facts = [];
    if (r.triangles != null) facts.push(r.triangles.toLocaleString() + " triangles");
    if (r.tier) facts.push(r.tier + " tier");
    if (r.views) facts.push(r.views + " more view" + (r.views === 1 ? "" : "s"));
    if (facts.length) box.append(el("div", { class: "small", text: facts.join(" · ") }));
    if (v || L) {
      const rv = v ? (model(v.model) || "a reviewer Evani.App could not name") + (v.attested ? "" : " (not attested)") + (v.at ? " · " + CF.when(v.at) : "") : (L.model || "?") + " · " + (L.account || "?") + (L.at ? " · " + CF.when(L.at) : "");
      const fb = el("div", { class: "fb" },
        el("div", { class: "fbh" }, el("span", { text: "⤵ Review of round " + r.n }), el("span", { text: scoreWords(s) }), el("span", { class: "by" }, "Reviewed by ", el("b", { text: rv }), L && L.self ? " · the author's own score" : "", L && L.reviews > 1 ? " · " + L.reviews + " reviews" : "")));
      const cats = (v && v.cats) || (L && L.score && L.score.cats);
      if (cats && !(v && v.code)) fb.append(el("div", { class: "wk", text: "Categories" }), catsBox(cats));
      if (L && L.note) fb.append(el("div", { class: "note", text: L.note }));
      const wrong = v ? v.wrong : L.wrong, fixes = v ? v.fixes : L.fixes;
      if (wrong && wrong.length) fb.append(el("div", { class: "wk", text: "What is wrong" }), el("ul", { class: "works" }, ...wrong.map(x => el("li", { text: x }))));
      if (fixes && fixes.length) fb.append(el("div", { class: "wk", text: "Fix list for round " + (r.n + 1) }), el("ol", { class: "works" }, ...fixes.map(x => el("li", { text: x }))));
      box.append(fb);
    } else box.append(el("div", { class: "note", text: last && c.step === "review" ? "The reviewer is looking at it" : last && c.step === "build" ? "Being built" : "Not reviewed" }));
    const tail = [];
    if (r.verdict) tail.push(r.verdict.trusted ? (r.verdict.beats_base ? "✓ " : "") + (r.verdict.why || (r.verdict.beats_base ? "Better than the version it was built on" : "Not better than the version it was built on")) : "Not a trusted review" + (r.verdict.why ? ": " + r.verdict.why : ""));
    if (r.folded) tail.push("Added to this project’s main code");
    if (r.send) tail.push("Evani.app: " + r.send.state + (r.send.reason ? " (" + r.send.reason + ")" : ""));
    if (tail.length) box.append(el("div", { class: "hand", text: tail.join(" · ") }));
    return box;
  }
  function bestOf(h) { let b = null; for (const r of h) { const s = scoreOf(r), t = s ? S100().of(s) : null; if (t != null && (!b || t > b.t)) b = { r, t, s }; } return b; }
  function history(c) {
    const h = c.history || [], tgt = c.target && c.target.reference;
    const best = bestOf(h);
    const sum = el("div", { class: "sumbar" }, el("span", {}, el("b", { text: "Round " + Math.max(c.n, h.length ? h[h.length - 1].n : 0) }), c.run ? " of " + c.run.round_cap : ""), el("span", { text: best ? "best " + scoreWords(best.s) + " (round " + best.r.n + ")" : "no score yet" }));
    const tl = el("div", { class: "tl" }, ...h.map((r, i) => roundBox(c, r, tgt, i === h.length - 1)));
    return el("div", { class: "cf-hist", "data-cf": "history" }, sum, tl, h.length ? null : el("div", { class: "small", text: "No round yet." }));
  }
  /* ---------- Details: the target, its prompt and the block's versions ---------- */
  function details(c, rec) {
    const t = c.target || {}, out = el("div", { class: "cf-det", "data-cf": "details" });
    if (!isCode(c)) {
      const from = t.from === "check" ? "the reference this run's online check locked" : t.from === "review" ? "the reference its last review was scored against" : t.from === "live" ? "the reference of the version on Evani.app" : t.from === "legacy" ? "the reference the old board scored against" : "";
      out.append(el("div", { class: "refbox" }, el("div", { class: "wk", text: "Target" }), pic(t.reference, "Target", "big", "No reference picture yet"), from ? el("div", { class: "small", text: "This is " + from + "." }) : null));
      const pr = el("div", { class: "prompt", "data-cf": "prompt" }, el("b", { text: "Prompt: " }), el("span", { text: t.prompt ? "loading…" : "not kept on this PC" }));
      if (t.prompt) ask(t.prompt).then(a => { const s = pr.children[1]; if (s) s.textContent = a && a.ok === true && a.kind === "text" ? a.text : (a && a.words) || "Couldn't load"; });
      out.append(pr);
    }
    const lines = [];
    if (rec && rec.live) lines.push("On Evani.app: version " + String(rec.live.version || "").slice(0, 12) + " · " + score(rec.live.score) + (rec.live.prompt ? " · prompt version " + rec.live.prompt.version : "") + (rec.live.checked_at ? " · checked " + CF.when(rec.live.checked_at) : ""));
    else lines.push("Not on Evani.app yet");
    if (rec && rec.local) lines.push("On this PC: version " + String(rec.local.version || "").slice(0, 12) + " · " + score(rec.local.score));
    if (rec && rec.held) lines.push("Waiting for approval on Evani.app: version " + String(rec.held.version || "").slice(0, 12));
    if (c.settings) lines.push("Its next round runs on " + model(c.settings.model) + (c.settings.reviewer_model && c.settings.reviewer_model !== c.settings.model ? " (Designer, builds it) and " + model(c.settings.reviewer_model) + " (Reviewer, scores it)" : " (Designer and Reviewer)") + " at " + c.settings.effort + ", " + c.settings.max_rounds + " round" + (c.settings.max_rounds === 1 ? "" : "s") + " a Go" + (c.settings.goal != null ? ", goal " + c.settings.goal + "/100" : ""));
    out.append(el("ul", { class: "works cf-vers" }, ...lines.map(x => el("li", { text: x }))));
    return out;
  }

  /* ---------- 1.5.176: Research: the sources the Designer looked at (reference only) ---------- */
  const researchOf = c => (c && c.research && typeof c.research === "object" ? c.research : null);
  function research(c) {
    const r = researchOf(c), list = r && Array.isArray(r.list) ? r.list : [];
    return el("div", { class: "cf-res", "data-cf": "research" },
      el("div", { class: "small", text: "What the Designer looked at for reference. Nothing from these is copied into the block." }),
      el("ol", { class: "cf-res-list" }, ...list.map(x => el("li", {},
        el("a", { href: String(x.link || ""), target: "_blank", rel: "noopener noreferrer", title: String(x.link || ""), text: String(x.name || x.link || "") }),
        el("span", { class: "cf-res-link", title: String(x.link || ""), text: String(x.link || "") }),
        el("span", { class: "cf-res-learned", text: String(x.learned || "") })))));
  }
  const OPEN = new Map(); // column -> { hist, details, research }: which of a card's folds are open (this page only)
  // A fold opened from elsewhere (the board's "Researched: N sources"): the card is drawn again with it open.
  CF.foldOpen = function (column, k) {
    if (!column || !/^(hist|details|research)$/.test(String(k))) return;
    OPEN.set(column, Object.assign({}, OPEN.get(column) || {}, { [k]: true }));
    drawn.delete(column);
    if (CF.state) CF.paint();
  };
  function card(c, s) {
    const b = CF.block(c.block), rec = (s.blocks || {})[c.block] || null, h = c.history || [], code = isCode(c);
    const pill = CF.pillOf(c), nt = note(c), st = CF.stateOf(c, s);
    const cap = c.run ? c.run.round_cap : 0, goal = c.run && typeof c.run.goal === "number" ? c.run.goal : c.settings && typeof c.settings.goal === "number" ? c.settings.goal : null;
    const round = c.run ? "Round " + Math.max(c.n, 1) + " of " + cap : c.n > 0 ? c.n + (c.n === 1 ? " round so far" : " rounds so far") : "No round yet";
    const bar = el("i", {}); bar.style.width = (cap > 0 ? Math.min(100, Math.round((Math.max(c.n, 0) / cap) * 100)) : 0) + "%";
    const scored = h.filter(r => scoreOf(r)), last = scored[scored.length - 1] || null;
    const sm = CF.seatModels(c);
    // The pictures row: Target and the latest result (a mechanic: its latest code review).
    let pics;
    if (code) pics = el("div", { class: "wsc-pics cf-codepics", "data-cf": "pics" }, codeBox([...h].reverse().find(r => r.review && r.review.code) || h[h.length - 1] || null, true));
    else {
      const lt = [...h].reverse().find(r => r.picture) || null;
      const latest = lt ? pic(lt.picture, "Round " + lt.n + " result", "", "") : pic(null, "", "", h.length ? "Round " + h[h.length - 1].n + " is being made" : "No round yet");
      pics = el("div", { class: "pics rvpics wsc-pics", "data-cf": "pics", "data-round": lt ? lt.n : 0 },
        slotOf(c.target && c.target.from === "check" ? "Target (locked)" : "Target", pic(c.target && c.target.reference, "Target", "", "No reference yet")),
        slotOf(lt ? "Latest result · round " + lt.n : "Latest result", latest));
      const ls = lt && scoreOf(lt); if (ls && typeof ls.total === "number") pics.setAttribute("data-total", String(ls.total)); if (ls && typeof ls.stars === "number") pics.setAttribute("data-score", String(ls.stars));
    }
    // The Evani.app line, as the old card had it: the live version, this PC's, and the block's flags.
    const flags = [];
    flags.push(el("span", { class: "lbl", text: "Scores" }));
    // the block's one number, as its record has it (F-08: never a best of the card's own)
    // 1.5.180 (the owner, 28 Nov 2026: "78.5/100 round 6", "On this PC: 75/100" and "On Evani.app: 47.5/100" side by side,
    // unexplained): each score says what it is. The newest round's is that round's review (the round line above); this PC's
    // is the version in this project's code, the round that was last added to it (a newer round that wasn't, because it was
    // not better or its column stopped first, scores apart from it); Evani.app's is the version live there.
    const localRound = rec && rec.local && rec.local.round ? h.find(r => r.round === rec.local.round) || null : null;
    flags.push(el("span", { class: "cf-scores", "data-cf": "scores" },
      el("span", { class: "wst" + (rec && rec.live ? " ok" : ""), "data-cf-score": "live", title: "The version people get from Evani.app now", text: rec && rec.live ? "Live on Evani.app: " + score(rec.live.score) : "Nothing live on Evani.app yet" }),
      rec && rec.local ? el("span", { class: "wst", "data-cf-score": "local", title: "The version in this project’s code on this PC: the last round that was added to it" + (localRound ? " (round " + localRound.n + ")" : "") + ". A newer round that wasn’t added keeps its own score in History.", text: "In this project on this PC: " + score(rec.local.score) + (localRound ? " (round " + localRound.n + ")" : "") }) : null));
    if (rec && rec.held) flags.push(el("span", { class: "pill wait", text: "Waiting for approval on Evani.app" }));
    for (const f of (rec && rec.flags) || []) if (f !== "missing-online" || (rec && rec.live)) flags.push(el("span", { class: "pill" + (f === "local-ahead-unsent" || f === "live-ahead" ? " max" : ""), text: FLAG[f] || f }));
    const acts = el("span", { class: "wsc-btns", "data-cf": "acts" });
    for (const a of CF.acts ? CF.acts(c, s) : []) acts.append(a);
    for (const a of typeof CF.threadBtns === "function" ? CF.threadBtns(c) : []) acts.append(a); // 1.5.162: See thread, in the full card too
    const o = OPEN.get(c.column) || {};
    const tog = (k, label, tip, none) => el("button", { type: "button", "data-cf-tog": k, "aria-expanded": String(!!o[k] && !none), title: tip, disabled: none, text: label });
    // 1.5.180: the status line is left out when it only says the block's reason again (the note below says it whole).
    const strip = s => String(s || "").replace(/…$/, "").trim();
    const sayings = nt ? [nt[1], nt[2]].filter(Boolean) : [];
    const lineDup = !!c.blocked && !!nt && !!strip(c.line) && sayings.some(w => strip(w).indexOf(strip(c.line)) === 0 || strip(c.line).indexOf(strip(w)) === 0);
    const line = el("span", { class: "cf-line", "data-cf-line": true, role: "status", hidden: lineDup || !c.line, text: lineDup ? "" : c.line });
    // "Your choices": each button's own plain words (view/commands.js data-cf-says), in the order of the buttons.
    const choices = Array.from(acts.children).filter(b => b.getAttribute && b.getAttribute("data-cf-says"));
    const choiceList = choices.length ? el("div", { class: "cf-choices", "data-cf": "choices" }, el("div", { class: "wk", text: "Your choices" }),
      el("ul", {}, ...choices.map(b => el("li", {}, el("b", { text: b.textContent }), ": " + b.getAttribute("data-cf-says"))))) : null;
    const passes = h.filter(r => r.review || (r.legacy && r.legacy.score)).length;
    const rs = researchOf(c);
    const root = el("div", { class: "wscard" },
      el("div", { class: "wsc-head cf-headst" }, el("div", { class: "cf-badge " + st[0], "data-cf": "state", role: "status", title: st[1] }, el("span", { text: st[1] })), el("div", { class: "wsc-id" },
        el("span", { class: "wsc-name", text: b.name, title: b.name + " · " + c.block }),
        el("span", { class: "wsc-sub", "data-cf": "settings", text: b.styleName + " · column " + CF.columnNo(c.column) + (c.settings ? " · " + CF.settingsWords(c.settings) : "") }))),
      el("div", { class: "wsc-state" },
        el("span", { class: "pill " + pill[0], "data-cf-pill": true, text: pill[1] }),
        line,
        CF.resultBox(CF.resultOf(c), "", false, c.column),
        // 1.5.204: what the root-cause repair did or found, beside the round's final result
        typeof CF.repairLine === "function" ? CF.repairLine(c.repair_view) : null),
      pics,
      compareChart(c, rec, roundOf(c), "cf-cmp-card"),
      el("div", { class: "wsc-prog", "data-cf": "round" },
        el("div", { class: "wsc-pl" }, el("b", { text: round }), el("span", { class: "wsc-sc", "data-cf-score": "newest", title: last ? "The review score of round " + last.n + ", the newest round that has one" : "" }, el("small", { text: last ? "Newest round (" + last.n + "): " : "No score yet" }), last ? scoreWords(scoreOf(last)) : "")),
        el("div", { class: "wsc-bar" }, bar),
        el("div", { class: "wsc-pl small", "data-cf": "goal" }, el("span", { text: goal === null ? "No goal" : "Goal " + goal + "/100" }), el("span", { text: passes + " review pass" + (passes === 1 ? "" : "es") }))),
      el("dl", { class: "wsc-who" }, seat("author", "Designer", c.seats && c.seats.author, sm.author, h.length > 0), seat("reviewer", "Reviewer", c.seats && c.seats.reviewer, sm.reviewer, h.length > 0)),
      el("div", { class: "wsc-note" + (nt && nt[0] ? " " + nt[0] : ""), "data-cf": "note", role: "status", hidden: !nt }, el("span", { class: "cf-nt", text: nt ? nt[1] : "" }), nt && nt[2] && typeof CF.reasonDetail === "function" ? CF.reasonDetail(nt[2], nt[1]) : null),
      el("div", { class: "wsc-pub cf-flags", "data-cf": "flags" }, ...flags),
      el("div", { class: "wsc-note cf-submit", "data-cf": "submit", role: "status", hidden: !(c.submit && c.submit.can === false && c.submit.words), title: c.submit && c.submit.can === false ? String(c.submit.words || "") : "" }, el("span", { class: "cf-nt", text: c.submit && c.submit.can === false ? String(c.submit.words || "") : "" })),
      el("div", { class: "wsc-note cf-resneed", "data-cf": "research-needed", role: "status", hidden: !(rs && rs.needed), title: rs && rs.needed ? String(rs.needed) : "" }, el("span", { class: "cf-nt", text: rs && rs.needed ? String(rs.needed) : "" })),
      // 1.5.208: its style's preview picture changed after its reference was locked (src/shared/commonsStylePreview.ts):
      // Evani.App's words, shown. 1.5.211: an own lock's note carries the owner's Make new reference (renewBtn below).
      el("div", { class: "wsc-note cf-renew", "data-cf": "renew", role: "status", hidden: !(c.renew && c.renew.words), title: c.renew && c.renew.words ? String(c.renew.words) + (c.renew.made_from ? " (made from " + String(c.renew.made_from) + "…, the style picture now " + String(c.renew.preview_now || "") + "…)" : "") : "" },
        el("span", { class: "cf-nt", text: c.renew && c.renew.words ? String(c.renew.words) : "" }),
        c.renew && c.renew.act && c.renew.act.words && c.renew.act.words !== c.renew.words ? el("span", { class: "cf-nt cf-renew-act", "data-cf": "renew-act", text: String(c.renew.act.words) }) : null,
        renewBtn(c)),
      el("div", { class: "wsc-acts", hidden: acts.children.length === 0 }, acts),
      choiceList,
      el("div", { class: "wsc-togs", role: "group", "aria-label": "Show more of this column" },
        tog("hist", "History", "Every round with its pictures and the reviewer's feedback", h.length === 0),
        tog("details", "Details", "The target picture, its prompt and the versions of this block", false),
        rs && rs.line ? tog("research", String(rs.line), "The sources the Designer looked at, for reference only: name, address and what was learned", false) : null));
    const rest = el("div", { class: "cf-rest" }, o.hist && h.length ? history(c) : null, o.details ? details(c, rec) : null, o.research && rs && rs.line ? research(c) : null);
    return el("div", { class: "col cf-st-" + (st[0] || "none"), "data-cf-column": c.column, "data-cf-state": st[0] || "none" }, root, rest);
  }

  // 1.5.211: Make new reference, on an own lock marked "Needs new reference" (Evani.App's c.renew.act says whether it can
  // start now). Evani.App itself asks twice before anything is made (view/commands.js CF.renewAskOf): the button shows
  // which question is waiting for his next click. A making on its way, or a column at work, rests the button.
  function renewBtn(c) {
    const a = c.renew && c.renew.act;
    if (!a || c.renew.where !== "own" || a.state === "done" && !c.renew.made_from) return null;
    const asked = typeof CF.renewAskOf === "function" ? CF.renewAskOf(c.column) : null;
    const making = a.state === "making";
    const label = making ? "Making the new reference…" : asked ? (asked.ask === 1 ? "Yes, make a new reference?" : "Last check: make it now?") : "Make new reference";
    const resting = !!asked && Date.now() < (asked.readyAt || 0);
    const b = el("button", { type: "button", class: "pri cf-renew-btn", "data-cf-cmd": "reference.renew", "data-cf-column": c.column, "data-cf-label": "Make new reference", disabled: making || (!a.can && !asked) || resting,
      title: asked ? String(asked.words || "") : a.can ? "Makes a new reference picture for this column from its own prompt and the style picture now (up to 3 pictures with ChatGPT, until one keeps to the style). Evani.App asks you twice first; the reference it has now is kept beside it, never deleted." : String(a.words || ""), text: label });
    // A question just asked: the button wakes once Evani.App takes its answer (view/commands.js CF.renewRest).
    if (resting && typeof CF.renewRest === "function") CF.renewRest(b, asked);
    return b;
  }

  /* ---------- 1.5.151: the Done log: finished columns, newest first, each opening its block in the Tree ---------- */
  // 1.5.199 (the owner, 2026-12-07: a card read "58.5" beside a round that scored 67.8): the big number is this round's own
  // score, labelled "this round" (a round with none: the newest round that has one, named by its number); the version live
  // on Evani.app has its own line, "Live on Evani.app: N/100", never standing in as the round's score. A round that went live
  // is both, and says so.
  const doneScores = (c, s, f) => {
    const rec = (s.blocks || {})[c.block], h = c.history || [];
    const own = f.round && scoreOf(f.round), any = own ? null : [...h].reverse().find(r => scoreOf(r));
    const mine = own || (any && scoreOf(any)), live = rec && rec.live && rec.live.score;
    const label = !mine ? " this round" : own ? (f.kind === "live" ? " this round, live on Evani.app" : " this round") : " round " + any.n;
    return [
      el("div", { class: "cf-done-sc", "data-cf": "done-score" }, el("b", { text: mine ? scoreWords(mine) : "no score" }), el("small", { text: label })),
      live && f.kind !== "live" ? el("div", { class: "cf-done-sc cf-done-live", "data-cf": "done-live" }, el("small", { text: "Live on Evani.app: " }), el("b", { text: score(live) })) : null
    ];
  };
  function doneEntry(c, s, f) {
    const b = CF.block(c.block), h = c.history || [], code = isCode(c), no = CF.columnNo(c.column);
    const lt = [...h].reverse().find(r => r.picture) || null;
    const ref = code ? pic(null, "", "", "No reference picture (a code item)") : pic(c.target && c.target.reference, "Reference", "", "No reference yet");
    const latest = code ? pic(null, "", "", "No picture (a code item)") : lt ? pic(lt.picture, "Round " + lt.n + " result", "", "") : pic(null, "", "", "No picture yet");
    // 1.5.198: a round not sent says its result and its reasons (withheld: the scores and what lost; failed: the 5 Whys).
    const res = f.kind === "unsent" ? CF.resultOf(c) : null;
    const badge = f.kind === "live" ? "✓ Live on Evani.app" : f.kind === "kept" ? "✓ Kept in this project" : f.kind === "dismissed" ? "✗ Rejected · dismissed" : f.kind === "rejected" ? "✗ Rejected on Evani.app" : res && res.kind === "withheld" ? CF.withheldWords(res) : res && res.kind === "failed" ? "⛔ Failed" : "Finished · not sent";
    const when = f.at ? (f.kind === "live" ? "Approved " : f.kind === "dismissed" ? "Dismissed " : f.kind === "rejected" ? "Rejected " : "Finished ") + CF.when(f.at) : "";
    // A rejection's line is his reason, and that it clears by itself (2 Dec 2026).
    const lineText = f.kind === "rejected" ? f.words + ". It clears from here by itself after 24 hours; Run again makes a new round." : c.line || "";
    const rn = f.round ? "round " + f.round.n : "";
    const tree = typeof CF.openInTree === "function";
    return el("li", { class: "cf-done-e " + f.kind + (res ? " r-" + res.kind : ""), "data-cf-done": c.column, "data-cf-block": c.block },
      el("div", { class: "cf-done-open", role: "button", tabindex: "0", "data-cf-done-open": c.column, "aria-disabled": tree ? null : "true", title: tree ? "Opens " + b.name + " in the Tree, selected, with its details" : "The Tree isn't loaded in this tab" },
        el("div", { class: "cf-done-top" },
          el("span", { class: "cf-badge " + (f.kind === "unsent" || f.kind === "dismissed" || f.kind === "rejected" ? "fin" : "live"), text: badge }),
          el("time", { datetime: f.at || "", text: when })),
        el("div", { class: "cf-done-name", title: b.name + " · " + c.block, text: b.name }),
        el("div", { class: "cf-done-sub", text: b.styleName + " · column " + no + (rn ? " · " + rn : "") }),
        ...doneScores(c, s, f),
        el("div", { class: "pics rvpics cf-done-pics", "data-cf": "done-pics" }, slotOf("Reference", ref), slotOf(lt ? "Latest · round " + lt.n : "Latest", latest)),
        compareChart(c, (s.blocks || {})[c.block] || null, f.round, "cf-cmp-done"),
        res ? CF.resultBox(res, "cf-done-result", false, c.column) : el("div", { class: "cf-done-line", title: lineText, text: lineText })),
      el("div", { class: "cf-done-acts" },
        tree ? el("button", { type: "button", "data-cf-done-open": c.column, title: "Opens " + b.name + " in the Tree, selected, with its details", text: "Open in Tree" }) : null,
        // 1.5.159: Run again sets it up as a draft in the Workshop (view/commands.js CF.againBtn); its Go there runs it.
        typeof CF.againBtn === "function" ? CF.againBtn(c.column, { class: "" }) : null,
        // 1.5.162: See thread (view/commands.js CF.threadBtns), after Run again; none when the column has no helper
        ...(typeof CF.threadBtns === "function" ? CF.threadBtns(c) : [])));
  }
  function doneSig(list, s) { return JSON.stringify(list.map(x => [x.c, (s.blocks || {})[x.c.block] || null, x.f.kind, x.f.at])) + (typeof CF.openInTree === "function"); }
  let doneLast = "";
  function paintDone(sh, s, list) {
    list.sort((a, b) => String(b.f.at).localeCompare(String(a.f.at)) || String(b.c.column).localeCompare(String(a.c.column)));
    const live = list.filter(x => x.f.kind === "live" || x.f.kind === "kept").length, dismissed = list.filter(x => x.f.kind === "dismissed").length, rejected = list.filter(x => x.f.kind === "rejected").length, unsent = list.length - live - dismissed - rejected;
    const bits = [];
    if (live) bits.push(live + " handed in");
    if (unsent) bits.push(unsent + " not sent");
    if (rejected) bits.push(rejected + " rejected (clears after 24 hours)");
    if (dismissed) bits.push(dismissed + " rejected, dismissed");
    sh.doneCount.textContent = list.length === 0 ? "nothing yet" : bits.join(" · ");
    const sig = doneSig(list, s);
    if (sig === doneLast) return;
    doneLast = sig;
    sh.doneList.replaceChildren(...(list.length ? list.map(x => doneEntry(x.c, s, x.f)) : [el("li", { class: "cf-done-none", text: "Finished columns come here by themselves: approved and live, or with nothing more to send." })]));
  }
  // A Done entry: a click (or Enter) opens its block in the Tree. Its Run again is commands.js's, on the root.
  function doneOpen(e) {
    const t = e.target && e.target.closest ? e.target.closest("[data-cf-done-open]") : null;
    if (!t || t.getAttribute("aria-disabled") === "true" || (e.target.closest && e.target.closest("[data-cf-cmd],img"))) return;
    if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
    if (e.type === "keydown" && e.preventDefault) e.preventDefault();
    const li = t.closest("[data-cf-done]"), key = li && li.getAttribute("data-cf-block");
    if (!key || typeof CF.openInTree !== "function") return;
    const said = CF.openInTree(key);
    if (said) CF.say(said);
  }
  // The Tree's "Work on this" / "View in Workshop" for a finished column: its Done entry, shown and marked.
  CF.showDone = function (column) {
    const sh = CF.shell; if (!sh || !sh.doneList) return false;
    const li = sh.doneList.querySelector('[data-cf-done="' + String(column).replace(/["\\]/g, "") + '"]');
    if (!li) return false;
    for (const x of sh.doneList.querySelectorAll(".cf-done-e.mark")) x.classList.remove("mark");
    li.classList.add("mark");
    if (li.scrollIntoView) li.scrollIntoView({ block: "nearest" });
    return true;
  };

  const drawn = new Map(); // column id -> { sig, node }: a card is replaced only when what it shows changed
  CF.parts.push({
    mount(sh) {
      drawn.clear();
      doneLast = "";
      sh.doneCount = el("small", { "data-cf": "donecount" });
      sh.doneList = el("ol", { class: "cf-done-list", "data-cf": "done", "aria-label": "Finished columns, newest first" });
      sh.done = el("section", { class: "cf-done", "data-cf": "donebox", "aria-label": "Done" }, el("h2", {}, el("span", { class: "wsh2t", text: "Done" }), sh.doneCount), sh.doneList);
      sh.doneBox = sh.done; // the Done log's own box, whole: a later view may put it elsewhere (it keeps its parts and clicks)
      sh.side.append(sh.done);
      sh.doneList.addEventListener("click", doneOpen);
      sh.doneList.addEventListener("keydown", doneOpen);
      // A fold opens or closes on its card only; nothing is sent.
      sh.cols.addEventListener("click", e => {
        const t = e.target && e.target.closest ? e.target.closest("[data-cf-tog]") : null;
        if (!t || t.disabled) return;
        const col = t.closest("[data-cf-column]"), id = col && col.getAttribute("data-cf-column");
        if (!id) return;
        const o = Object.assign({}, OPEN.get(id) || {}), k = t.getAttribute("data-cf-tog");
        o[k] = !o[k]; OPEN.set(id, o);
        drawn.delete(id);
        if (CF.state) CF.paint();
      });
    },
    paint(s) {
      const sh = CF.shell, all = s.columns || [];
      const hold = !!(s.gate && s.gate.hold && s.gate.hold.on);
      // 1.5.151: a finished column leaves the row for the Done log; nothing is sent or removed for it.
      const done = [], cols = [];
      for (const c of all) { const f = CF.finishedOf(c); if (f) done.push({ c, f }); else cols.push(c); }
      const keep = new Set();
      const nodes = cols.map(c => {
        keep.add(c.column);
        const sig = JSON.stringify([c, (s.blocks || {})[c.block] || null, hold, OPEN.get(c.column) || null]);
        const had = drawn.get(c.column);
        if (had && had.sig === sig) return had.node;
        const node = card(c, s);
        drawn.set(c.column, { sig, node });
        return node;
      });
      for (const k of [...drawn.keys()]) if (!keep.has(k)) drawn.delete(k);
      const now = sh.cols.children;
      if (now.length !== nodes.length || nodes.some((n, i) => now[i] !== n)) sh.cols.replaceChildren(...nodes);
      sh.cols.hidden = cols.length === 0;
      sh.empty.hidden = cols.length > 0;
      // 1.5.139: the Workshop is this project's own; a project whose folder lacks the blocks' code says where they are worked on.
      sh.empty.textContent = cols.length > 0 ? "" : s.engine === false ? "This project's Workshop has no columns: its folder doesn't hold the Evani.commons blocks' code." + (s.home_name ? " They are worked on in " + s.home_name + "'s Workshop. The Tree shows every block's state, the same as in " + s.home_name + "." : "") + " Hold all above is the same for every project on this PC." : done.length ? "Every column is done: each one is in the Done log. Run again there sets one up as a draft to start again, or add a column for a block to start." : "No columns yet. Add one for a block to start.";
      paintDone(sh, s, done);
    }
  });
})();
