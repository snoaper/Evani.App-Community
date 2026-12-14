/* Evani.commons 1.5.154: the Workshop redesign (the owner's mock-up of 2026-11-25; his answer in Evani.Dev's chat:
   "Yes, with all four changes"). Kept in .evani/shots/commons-workshop-redesign/mockup.png.
   The page is sorted by what each column needs (view/attention.js), not drawn as one sideways row of equal cards:
   - the header: the views (1.5.158: Workshop and Library), and top right Add column, Build your own scene and Tree;
   - a status strip: Working, Queued, Waiting, Blocked, Completed today, and "Completed items are auto-moved to
     Library" with View Library;
   - search, Block / Style / Sort, the chips (1.5.158: All / Working / Queued / Waiting / Blocked / Completed) and a
     grid / list switch;
   - Drafts: draft columns (not set up, never started) with their model pickers, drawn by view/drafts.js (CF.draftCard);
   - Working Now: a small card per working column, its locked target and its latest result side by side, the same size
     (amendment 2, Bible REPO-44), the score, round n of m, Designer and Reviewer, and Stop / … (1.5.160: no Submit: a
     run sends by itself, commands.js CF.acts);
   - Queue / Waiting: one row per queued, waiting or stopped column, with its reason;
   - Blocked (1.5.154's Attention section): each blocked column says "Needs you" or "Will clear by itself", its whole reason, what happens next, and
     a Resolve that runs the action for that kind of block (amendment 3, view/attention.js); 1.5.160: the one place
     Submit is offered, where an automatic send failed: a run that ended unsent ("Ready to submit", Submit its button)
     and a blocked column Submit can still rescue (Submit beside its Resolve);
   - Activity (the side): Now, Waiting / Queued, Blocked / Needs attention, Recent and View full history (the log,
     view/log.js, as it was).
   Finished columns go to the Completed section (the Done log of view/cards.js when it is there; 1.5.158); Library lists
   every block with its versions. "…" or Open shows the column's full card (view/cards.js: History, Details, Remove…)
   in a panel. Every click that acts is the existing command (commands.js: one evani.commons.cmd); looking, filtering
   and opening send nothing.
   1.5.158 (the owner, 2026-11-26: "these two filter areas seem to conflict we should probably remove Attention and move
   completed to the below as workshop and library change screens and the rest are meerly filters", and "also the
   completed should not be mixed with queued they should have their own section"):
   - the header's views are Workshop and Library only; Attention is gone (the Blocked chip and the Blocked section show
     the same columns), and Completed is the last chip of the filter row: All / Working / Queued / Waiting / Blocked /
     Completed. Every chip only filters the Workshop; none changes the view.
   - a handed-in column (Evani.app confirmed its round waits in its approval queue: CF.stateOf "hand", resting; 1.5.166)
     leaves Queue /
     Waiting for the Completed section at the bottom of the Workshop: its "Handed in" part (rows with their Reference and
     Latest pictures and Run again / …), then its "Done" part, the Done log of view/cards.js (approved and live,
     or nothing more to send). The Completed chip shows only that section.
   - a view that no longer exists (the old Attention or Completed) opens the Workshop: Attention with the unfiltered
     list, Completed with the Completed chip. */
(function () {
  "use strict";
  const CF = window.CF;
  if (!CF || !CF.el || typeof CF.statusOf !== "function") return;
  const el = CF.el;
  const B = (CF.board = { q: "", cat: "", style: "", sort: "priority", chip: "all", list: false, open: null, hist: false, mark: "" });
  const ORDER = { blocked: 0, working: 1, queued: 2, waiting: 3, handed: 4, done: 5 };
  // The filter row's chips, in order: each only filters the Workshop's list.
  const CHIPS = ["all", "working", "queued", "waiting", "blocked", "completed"];
  const chipWord = k => (k === "all" ? "All" : k === "completed" ? "Completed" : CF.STATUS_WORDS[k]);
  // Handed in: Evani.app confirmed its round waits in its approval queue (view/cards.js CF.handinOf "pending", 1.5.166)
  // and nothing else is under way or waiting for it. Approval is the owner's alone, on Evani.app: no words say "your".
  const HANDED_WORDS = CF.HANDED_WORDS || "Handed in: waiting for Evani.app approval";
  const handed = c => !c.wait && !c.stop && !c.blocked && typeof CF.stateOf === "function" && (CF.stateOf(c, CF.state) || [])[0] === "hand";
  // The board's own place for a column: the status (view/attention.js), with a resting handed-in column apart.
  const placeOf = c => { const st = CF.statusOf(c); return (st === "queued" || st === "waiting") && handed(c) ? "handed" : st; };
  const chipOf = c => { const p = placeOf(c); return p === "handed" || p === "done" ? "completed" : p; };
  const SEAT = { none: ["", "Not started"], starting: ["wait", "Starting"], working: ["act", "Working"], idle: ["", "Between turns"], ended: ["ok", "Finished"] };
  const model = m => { const s = String(m || "").trim(); if (!s) return ""; const at = s.indexOf("@"), f = at < 0 ? s : s.slice(0, at); return f.charAt(0).toUpperCase() + f.slice(1) + (at < 0 ? "" : " " + s.slice(at + 1)); };
  const title = s => String(s || "").split("-").filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  const catOf = key => { const a = CF.block(key).asset; if (/^mine:/.test(a)) return "My items"; const f = a.split("-")[0] || ""; return f === "mechanic" ? "Mechanics" : f === "material" ? "Materials" : title(f); };
  const scoreOf = r => (!r ? null : S100().of(r.review) != null ? S100().of(r.review) : r.legacy ? S100().of(r.legacy.score) : null);
  // 1.5.161: every score reads N/100 through the tab's one helper (score100.js); display only.
  const S100 = () => window.EvaniScore100;
  const lastScore = c => { const h = c.history || []; for (let i = h.length - 1; i >= 0; i--) { const v = scoreOf(h[i]); if (v != null) return { v, n: h[i].n }; } return null; };
  const latestPic = c => { const h = c.history || []; for (let i = h.length - 1; i >= 0; i--) if (h[i].picture) return h[i]; return null; };
  const today = iso => { const d = new Date(iso), n = new Date(); return !isNaN(d.getTime()) && d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate(); };

  // The two pictures, the same size: the column's locked target and its latest round (the block's own as a fall-back).
  function pair(c, s, size) {
    const p = (s.pictures || {})[c.block] || {}, lt = latestPic(c), h = c.history || [];
    const code = /@code$/.test(String(c.block || ""));
    const name = CF.block(c.block).name;
    if (typeof CF.pics !== "function") return el("div", { class: "cfb-nopics", text: "Pictures need a newer Evani.App" });
    return CF.pics(null, {
      reference: [c.target && c.target.reference, p.reference].filter(Boolean),
      latest: [lt && lt.picture, p.latest].filter(Boolean),
      none: code ? "Code item: no picture" : "No reference yet",
      noneLatest: code ? "Code item: its review is under Open" : h.length ? "Round " + h[h.length - 1].n + " is being made" : "No result yet",
      title: name + " · column " + CF.columnNo(c.column), size: size || "m"
    });
  }
  // A card's buttons: the existing ones (commands.js CF.acts), Remove left to the full card, and "…" to open it.
  // A duplicate's "Remove this duplicate column" (1.5.156) is its one way out, so it stays on the card.
  function buttons(c, s, withOpen) {
    const out = (CF.acts ? CF.acts(c, s) : []).filter(b => b.getAttribute("data-cf-cmd") !== "column.remove" || b.hasAttribute("data-cf-label"));
    // 1.5.162: See thread, before "…" (view/commands.js CF.threadBtns); no helper, no button
    if (typeof CF.threadBtns === "function") out.push(...CF.threadBtns(c));
    if (withOpen) out.push(el("button", { type: "button", class: "cfb-more", "data-cfb-open": c.column, "aria-label": "Open column " + CF.columnNo(c.column) + ": History, Details, Remove", title: "Open: History, Details, Remove and every setting of this column", text: "…" }));
    return out;
  }
  function seatRow(label, st, m, role) {
    const x = SEAT[(st && st.state) || "none"] || SEAT.none;
    return el("div", { class: "cfb-seat", "data-cfb-seat": role || "" }, el("i", { class: "cfb-dot " + x[0] }), el("b", { text: label }), el("span", { class: "cfb-m", title: m || "", text: m || "—" }), el("span", { class: "wst " + x[0], text: x[1] }));
  }
  function workCard(c, s) {
    const b = CF.block(c.block), h = c.history || [], ls = lastScore(c);
    const cap = c.run ? c.run.round_cap : 0;
    const bar = el("i", {}); bar.style.width = (ls ? Math.max(0, Math.min(100, ls.v)) : cap > 0 ? Math.min(100, Math.round((Math.max(c.n, 0) / cap) * 100)) : 0) + "%";
    const lastRev = [...h].reverse().find(r => r.review) || null;
    const sm = typeof CF.seatModels === "function" ? CF.seatModels(c) : null;
    const pill = CF.pillOf ? CF.pillOf(c) : ["run", "Working"];
    const main = typeof CF.reviewedNow === "function" && CF.reviewedNow(c);
    const cant = c.submit && c.submit.can === false ? String(c.submit.words || "") : "";
    return el("article", { class: "cfb-card" + (B.mark === c.column ? " cfb-mark" : ""), "data-cfb-column": c.column, "data-cfb-reviewed": main ? "yes" : "no" },
      el("div", { class: "cfb-ch" },
        el("div", { class: "cfb-id" }, el("b", { class: "cfb-name", text: b.name, title: b.name + " · " + c.block }), el("span", { class: "cfb-sub", text: b.styleName + " · column " + CF.columnNo(c.column) })),
        el("span", { class: "pill " + pill[0], text: pill[1] })),
      pair(c, s, "m"),
      el("div", { class: "cfb-prog" }, el("div", { class: "cfb-bar" }, bar),
        el("div", { class: "cfb-pl" }, el("b", { text: ls ? S100().text(ls.v) : "No score yet" }), el("span", { text: c.run ? "Round " + Math.max(c.n, 1) + " of " + cap : c.n > 0 ? "Round " + c.n : "No round yet" }))),
      el("div", { class: "cfb-who" },
        // 1.5.161: the model the next round runs on, as soon as it is saved (view/cards.js CF.seatModels)
        seatRow("Designer", c.seats && c.seats.author, sm ? sm.author.words : model((c.settings && c.settings.model) || (h.length ? h[h.length - 1].author : "")), "author"),
        seatRow("Reviewer", c.seats && c.seats.reviewer, sm ? sm.reviewer.words : lastRev ? model(lastRev.review.model) : "", "reviewer")),
      el("p", { class: "cfb-line", text: c.line || "" }),
      research(c),
      cant ? el("p", { class: "cfb-cant", text: cant }) : null,
      el("div", { class: "cfb-acts" }, ...buttons(c, s, true)));
  }
  // 1.5.176 (research is a must, TOOL-41): what the Designer looked at, "Researched: N sources", opening the full card
  // with its list; or, while the round owes research and has none yet, why ("Research needed: …"). Looking sends nothing.
  function research(c) {
    const r = c.research && typeof c.research === "object" ? c.research : null;
    if (!r) return null;
    if (r.needed) return el("p", { class: "cfb-res need", "data-cfb-research": "needed", role: "status", title: String(r.needed), text: String(r.needed) });
    if (!r.line) return null;
    return el("p", { class: "cfb-res", "data-cfb-research": "done" }, el("button", { type: "button", class: "cfb-reslink", "data-cfb-open": c.column, "data-cfb-fold": "research", title: "Opens this column with the sources the Designer looked at: name, address and what was learned", text: String(r.line) }));
  }
  function reasonOf(c) {
    if (c.stop) return "Stopped by " + (CF.who ? CF.who(c.stop.by) : c.stop.by) + (c.stop.why ? ": " + c.stop.why : "");
    if (c.wait) return String(c.wait.words || "Waiting");
    // a run that ended without finishing: the Done log's own state words (view/cards.js CF.stateOf) when they say more
    const st = typeof CF.stateOf === "function" ? CF.stateOf(c, CF.state) : null;
    if (st && st[0] === "hand") return HANDED_WORDS;
    // 1.5.166: handed in but not confirmed just now (Evani.app couldn't be asked, or is still checking it): its own words
    const hi = st && st[0] === "wait" && typeof CF.handinOf === "function" ? CF.handinOf(c) : null;
    if (hi && hi.words) return String(hi.words);
    if (st && st[0] === "bad" && st[1]) return String(st[1]).replace(/^[^A-Za-z]+/, "") + ": open it to see why, or press Go to run it again";
    if (c.n > 0 || c.step === "done") return (st && st[1] ? String(st[1]).replace(/^[^A-Za-z]+/, "") + ": its" : "Its") + " run has ended. Run again sets it up as a draft to start again";
    return "Not started yet: press Go to start it";
  }
  function queueRow(c, s) {
    const b = CF.block(c.block), st = placeOf(c), pill = CF.pillOf ? CF.pillOf(c) : ["", CF.STATUS_WORDS[st] || "Handed in"];
    // 1.5.161: the Designer the next round runs on ("Opus 5.5 → next: Fable 5.2" while the last round's was another)
    const designer = typeof CF.seatModels === "function" ? CF.seatModels(c).author.words : model(c.settings && c.settings.model);
    const reason = reasonOf(c);
    return el("div", { class: "cfb-row" + (B.mark === c.column ? " cfb-mark" : ""), role: "row", "data-cfb-column": c.column, "data-cfb-status": st },
      el("div", { class: "cfb-item", role: "cell" }, pair(c, s, "s"), el("div", { class: "cfb-id" }, el("b", { class: "cfb-name", text: b.name, title: b.name + " · " + c.block }), el("span", { class: "cfb-sub", text: "column " + CF.columnNo(c.column) }))),
      el("div", { role: "cell", class: "cfb-c-block" }, el("span", { class: "cfb-chip", text: catOf(c.block) })),
      el("div", { role: "cell", class: "cfb-c-style" }, el("span", { class: "cfb-chip", text: b.styleName || "—" })),
      // Each part in its own space (27 Nov 2026, Evani.Dev column 143: the reason was drawn over the status pill): words
      // that don't fit end in "…", and the whole of them is the part's tooltip (board.css .cfb-cut).
      el("div", { role: "cell", class: "cfb-c-status" }, el("span", { class: "pill cfb-cut " + pill[0], title: pill[1], text: pill[1] })),
      el("div", { role: "cell", class: "cfb-c-reason", title: reason }, el("span", { class: "cfb-cut3", text: reason })),
      // 1.5.179: the Designer's and the Reviewer's model and the effort, changed right here (seatPick below)
      seatPick(c, s, designer),
      el("div", { role: "cell", class: "cfb-acts" }, ...buttons(c, s, true)));
  }
  // 1.5.179 (the owner, 28 Nov 2026, with a picture of this row: "we need to be able to edit the model and model effort in
  // this area"): the Assigned cell holds the column's Designer and Reviewer models and its effort as three small lists.
  // The lists are Evani.App's own (state().draft_models, as the draft card's: the trusted Claude models of the helper
  // types switched on in Settings, each with the efforts it runs at); a model with no allowance now says so ("no
  // allowance until …", state().model_room) and can still be picked. A pick is ONE cmd { type: "column.settings", column,
  // <field>: value }: the column keeps it for its next Go, one line goes in its history, and nothing starts or is sent.
  // A column at work shows the same lists greyed, with why; Evani.App refuses a change then anyway (and any change that is
  // not the owner's own click). One effort serves both seats, as on the draft card.
  // 1.5.191 (the owner, 2 Dec 2026: "every single AI model that can should be available [...] I can't even see the open AI
  // models in here"): the Designer's list is every model Evani.App can run for a column (Claude, the ChatGPT accounts', the
  // model providers' and Evani Cloud's), each outside the trusted list marked so in plain words (its `note`, and its `why`
  // as the tooltip); the Reviewer's list is state().reviewer_models, only the trusted ones (an older Evani.App without it:
  // draft_models, as before). A model on a paid account says it asks first; picking it spends nothing.
  const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
  const EFFORT_NAME = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };
  const RUN_STEPS = ["check_online", "build", "review", "fold", "pack", "send"];
  // Why the column's models can't be changed now ("" when they can).
  function seatBusy(c) {
    const at = r => { const x = c.seats && c.seats[r] && c.seats[r].state; return x === "starting" || x === "working"; };
    if (at("author") || at("reviewer") || (RUN_STEPS.indexOf(c.step) >= 0 && !c.stop && !c.blocked)) return "Column " + CF.columnNo(c.column) + " is at work: its models and effort can be changed once it is stopped or its run has ended";
    return "";
  }
  CF.seatBusy = seatBusy;
  function seatPick(c, s, designer) {
    const models = s && Array.isArray(s.draft_models) ? s.draft_models : null;
    const rmodels = s && Array.isArray(s.reviewer_models) ? s.reviewer_models : models;
    const room = (s && s.model_room) || {};
    const cmdOk = !!(window.evani && window.evani.commons && typeof window.evani.commons.cmd === "function");
    // An older Evani.App without the lists: the model as it was, in words.
    if (!models || !cmdOk) return el("div", { role: "cell", class: "cfb-c-who", title: designer || "" }, el("span", { class: "cfb-cut2", text: designer || "—" }));
    const st = c.settings || null, sm = typeof CF.seatModels === "function" ? CF.seatModels(c) : null;
    const dm = st ? st.model : (sm && sm.author.now) || "";
    const rm = st ? st.reviewer_model || st.model : (sm && sm.reviewer.now) || dm;
    const ef = st ? st.effort : "";
    const busy = seatBusy(c), no = CF.columnNo(c.column);
    const nameOf = m => { const r = models.find(x => x.model === m) || (rmodels || []).find(x => x.model === m); return r ? r.name : CF.modelName ? CF.modelName(m) : String(m || ""); };
    const noteOf = m => { const r = models.find(x => x.model === m); return r && r.note ? String(r.note) : ""; };
    const whyOf = m => { const r = models.find(x => x.model === m); return r && r.why ? String(r.why) : ""; };
    const roomOf = m => (room[m] ? String(room[m]) : "");
    const pick = (field, label, list, value, none) => {
      const box = el("select", { class: "cfb-sp-sel", "data-cfb-seat-field": field, "data-cf-column": c.column, "aria-label": label + " for column " + no, disabled: !!busy });
      if (!value) box.append(el("option", { value: "", text: none }));
      box.append(...list.map(x => el("option", { value: x[0], text: x[1], title: x[2] || null })));
      if (!value) box.value = "";
      else {
        box.value = String(value);
        if (box.value !== String(value)) { box.append(el("option", { value: String(value), text: field === "effort" ? EFFORT_NAME[value] || String(value) : nameOf(value) })); box.value = String(value); }
      }
      return box;
    };
    // 1.5.191 (the owner, 2 Dec 2026: the lists read "Fable 5.2 · no all…"): a list shows the model's name alone, whole;
    // "no allowance until …" is the option's tooltip and the row's one note line below the lists (roomLine).
    // 1.5.193: a Designer outside the trusted list says so in its option's tooltip and on that note line; the Reviewer's list
    // is only trusted models (state().reviewer_models).
    const mopts = models.map(m => [m.model, m.name, [m.note ? m.name + ": " + m.note : "", roomOf(m.model) ? m.name + ": " + roomOf(m.model) : ""].filter(Boolean).join(" · ")]);
    const ropts = (rmodels || []).map(m => [m.model, m.name, roomOf(m.model) ? m.name + ": " + roomOf(m.model) : ""]);
    const efforts = (() => {
      const own = models.concat(rmodels || []).filter(m => m.model === dm || m.model === rm).map(m => m.efforts);
      const ok = own.length ? EFFORTS.filter(e => own.every(x => x.length === 0 || x.indexOf(e) >= 0)) : EFFORTS;
      return (ok.length ? ok : EFFORTS).map(e => [e, EFFORT_NAME[e] || e]);
    })();
    const seat = (label, hint, field, value, none) => {
      const r = value && field !== "effort" ? roomOf(value) : "";
      const shown = value ? (field === "effort" ? EFFORT_NAME[value] || value : nameOf(value)) : "not picked";
      const n = field === "model" && value ? noteOf(value) : "";
      const tip = busy || (label + " (" + hint + "): " + shown + (n ? " (" + n + ")" : "") + (r ? ", " + r + ": it waits for it, never runs on another model" : "") + ". " + (field === "model" && value && whyOf(value) ? whyOf(value) + " " : field === "reviewer_model" ? "Only trusted models review, so a passed round can go to Evani.app for your approval. " : "") + "A change is kept for the next Go; nothing starts by itself.");
      return el("label", { class: "cfb-sp-row", "data-cfb-sp": field, title: tip },
        el("span", { class: "cfb-sp-lab", text: label }),
        pick(field, label, field === "effort" ? efforts : field === "reviewer_model" ? ropts : mopts, value, none));
    };
    // 1.5.191: one note line under the three lists, always there (empty when every model has room), so a row is the same
    // height with or without "no allowance until …" and a pick never pushes the rows below it down (the owner, 2 Dec 2026:
    // "every time I do something, it moves all over the place").
    const roomWords = [...new Set([dm, rm].filter(Boolean))].filter(m => roomOf(m)).map(m => nameOf(m) + ": " + roomOf(m)).join(" · ");
    // 1.5.193: the Designer's "not on the trusted list" note shares the one line (the row stays one height).
    const noteWords = dm && noteOf(dm) ? nameOf(dm) + ": " + noteOf(dm) : "";
    const lineWords = [roomWords, noteWords].filter(Boolean).join(" · ");
    const lineTip = [roomWords ? roomWords + ". It waits for its allowance, never runs on another model." : "", noteWords ? whyOf(dm) || noteWords : ""].filter(Boolean).join(" ");
    const roomLine = el("p", { class: "cfb-sp-room", "data-cfb-room": roomWords ? "yes" : "", "data-cfb-note": noteWords ? "yes" : null, title: lineTip || null, "aria-hidden": lineWords ? null : "true", text: lineWords || " " });
    return el("div", { role: "cell", class: "cfb-c-who cfb-sp" + (busy ? " cfb-sp-busy" : ""), "data-cfb-seatpick": c.column },
      seat("Designer", "builds it", "model", dm, "Pick…"),
      seat("Reviewer", "scores it", "reviewer_model", rm, "Pick…"),
      seat("Effort", "both seats", "effort", ef, "Pick…"),
      roomLine);
  }
  // A pick: one cmd, in the order made (view/drafts.js CF.draftSend keeps one at a time). A refusal is said, and the row
  // goes back to what the column keeps.
  // 1.5.191 (the owner, 2 Dec 2026: "It doesn't need to do that, it just needs to switch"): a pick is kept quietly. No line
  // at the top of the page (it pushed the whole board down), no reading of its own: Evani.App's "the state changed" brings
  // the column's new settings, and only that row is drawn again. A refusal is said, and only that row goes back.
  async function seatPicked(box) {
    const column = box.getAttribute("data-cf-column"), field = box.getAttribute("data-cfb-seat-field"), v = String(box.value || "");
    if (CF.unread) { if (typeof CF.rest === "function") CF.rest(CF.unread); rows.delete(column); return draw(); }
    if (!column || !field || !v) { rows.delete(column); return draw(); }
    const args = { type: "column.settings", column, [field]: v };
    let a;
    if (typeof CF.draftSend === "function") a = await CF.draftSend(args);
    else {
      try { a = await window.evani.commons.cmd(args); } catch (e) { a = { ok: false, words: "Evani.App did not answer (" + String((e && e.message) || e).slice(0, 120) + ")" }; }
      CF.say(a && a.ok === true ? "" : (a && a.words) || "Evani.App refused that, without saying why");
    }
    if (!(a && a.ok === true)) { rows.delete(column); draw(); }
  }
  // 1.5.179: a row is drawn again only when what it shows changes, so a list the owner has open is never taken away under
  // his pointer by the next "the state changed" (as view/drafts.js does for its cards since 1.5.161).
  const rows = new Map(); // column -> { sig, node }
  function rowNodes(list, s) {
    const seen = new Set(), a = typeof document !== "undefined" ? document.activeElement : null;
    const out = list.map(c => {
      seen.add(c.column);
      let sig;
      try { sig = JSON.stringify([c, ((s && s.pictures) || {})[c.block] || null, (s && s.draft_models) || null, (s && s.reviewer_models) || null, (s && s.model_room) || null, B.mark === c.column, placeOf(c), reasonOf(c), CF.pillOf ? CF.pillOf(c) : null, threadHost()]); } catch (e) { sig = String(Math.random()); }
      const had = rows.get(c.column);
      // the list he is in keeps its row until he leaves it (focusout draws it again)
      const inIt = !!had && !!a && typeof had.node.contains === "function" && had.node.contains(a) && typeof a.hasAttribute === "function" && a.hasAttribute("data-cfb-seat-field");
      if (had && (had.sig === sig || inIt)) return had.node;
      const node = queueRow(c, s);
      rows.set(c.column, { sig, node });
      return node;
    });
    for (const k of Array.from(rows.keys())) if (!seen.has(k)) rows.delete(k);
    return out;
  }
  // Puts `nodes` in `box`, touching nothing when they are the same ones in the same order.
  // 1.5.191 (the owner, 2 Dec 2026: "every time I do something, it moves all over the place. Stop it"): only the nodes
  // that changed are taken out or put in. The whole list used to be taken down and put back whenever one row changed,
  // which closed a list he had open, took its focus, and left the browser nothing to keep the page still by.
  function place(box, nodes) {
    const now = box.children;
    if (now.length === nodes.length && nodes.every((n, i) => now[i] === n)) return;
    const want = new Set(nodes);
    for (const n of Array.from(now)) if (!want.has(n)) n.remove();
    nodes.forEach((n, i) => { if (box.children[i] !== n) box.insertBefore(n, box.children[i] || null); });
  }
  // Each Working Now card and Blocked item, drawn again only when what it shows changed (as the rows are), so an update
  // that is about one column leaves every other card, and its pictures, as they are.
  const cards = new Map(); // kind + column -> { sig, node }
  // Whether this Evani.App can open a helper's thread (view/commands.js CF.threadBtns rests its button otherwise): a kept
  // row or card is drawn again when that changes, as when what it shows changes.
  const threadHost = () => { const E = typeof window !== "undefined" ? window.evani : null; return !!(E && E.threads && typeof E.threads.open === "function") && (typeof threadsOpen !== "function" || !!threadsOpen()); };
  function keyed(kind, list, s, make, extra) {
    const seen = new Set();
    const out = list.map(c => {
      const k = kind + " " + c.column;
      seen.add(k);
      let sig;
      try { sig = JSON.stringify([c, ((s && s.pictures) || {})[c.block] || null, (s && s.gate) || null, B.mark === c.column, CF.pillOf ? CF.pillOf(c) : null, threadHost(), extra ? extra(c) : null]); } catch (e) { sig = String(Math.random()); }
      const had = cards.get(k);
      if (had && had.sig === sig) return had.node;
      const node = make(c, s);
      if (node) cards.set(k, { sig, node }); else cards.delete(k);
      return node;
    }).filter(Boolean);
    for (const k of Array.from(cards.keys())) if (k.indexOf(kind + " ") === 0 && !seen.has(k)) cards.delete(k);
    return out;
  }

  // ---- 1.5.191: the list stays still while the owner works in it ----
  // Held: his focus is in the Queue / Waiting or Handed in list, or his pointer is over it. While held, the rows keep the
  // order they have on the screen: a row whose column moved on (it started, finished or was removed) stays where it is,
  // greyed, and a new row comes in at the bottom; the list catches up as soon as he leaves it.
  const inTable = n => !!n && !!sh && ((sh.queue && sh.queue.contains(n)) || (sh.handed && sh.handed.contains(n)));
  function held() {
    const a = typeof document !== "undefined" ? document.activeElement : null;
    return B.over || (!!a && a !== document.body && inTable(a));
  }
  const GONE = "This column has moved on: the list shows where it went once you leave the list";
  function holdOrder(box, nodes) {
    const by = new Map(nodes.map(n => [n.getAttribute("data-cfb-column"), n]));
    const out = [];
    for (const p of Array.from(box.children)) {
      if (!p.hasAttribute || !p.hasAttribute("data-cfb-column")) continue;
      const k = p.getAttribute("data-cfb-column");
      if (by.has(k)) { out.push(by.get(k)); by.delete(k); }
      else { if (!p.classList.contains("cfb-gone")) { p.classList.add("cfb-gone"); p.setAttribute("title", GONE); for (const x of p.querySelectorAll("button,select")) if (x !== document.activeElement) x.disabled = true; } out.push(p); }
    }
    for (const n of nodes) if (by.has(n.getAttribute("data-cfb-column"))) out.push(n);
    return out;
  }
  // A drop-down he may have open: from his press on it (or a key that opens it) until he picks, leaves it or presses
  // Escape. Until then the board is not drawn at all, so nothing can close it or move it from under his pointer; the
  // drawing waits (never more than a minute) and is done the moment he is out of it.
  const PICKS = "select[data-cfb-seat-field],select[data-cf-draft-field]";
  let late = false;
  function pickOpen() {
    const a = typeof document !== "undefined" ? document.activeElement : null;
    if (!B.pick || a !== B.pick || !B.pick.isConnected || Date.now() - B.pickAt > 60000) { B.pick = null; return false; }
    return true;
  }
  function pickDone(t) { if (t && B.pick && t !== B.pick) return; B.pick = null; if (late) { late = false; setTimeout(draw, 0); } }
  // Where the owner is looking: the list he is in, else the first row, card or section in view. After a drawing the page
  // is scrolled by just as much as that moved, so whatever was added or taken away above it, it stays where it was on the
  // screen (the browser's own scroll anchoring is off for the board: it lost its anchor whenever a row was redrawn).
  const ANCHORS = ".cfb-row[data-cfb-column],.cfb-card[data-cfb-column],.cfb-attn[data-cfb-column],[data-cf-draft-id],[data-cfb-sec]";
  const keyOf = n => (n.getAttribute("data-cfb-column") ? (n.classList.contains("cfb-row") ? "row" : n.classList.contains("cfb-card") ? "card" : "attn") + ":" + n.getAttribute("data-cfb-column") : n.getAttribute("data-cf-draft-id") ? "draft:" + n.getAttribute("data-cf-draft-id") : "sec:" + n.getAttribute("data-cfb-sec"));
  const topOf = n => (n && typeof n.getBoundingClientRect === "function" ? n.getBoundingClientRect() : null);
  function anchorNow() {
    if (!sh || !sh.board || sh.board.hidden || typeof sh.board.querySelectorAll !== "function") return null;
    const a = typeof document !== "undefined" ? document.activeElement : null;
    let n = a && a !== document.body && sh.board.contains(a) && a.closest ? a.closest(ANCHORS) : null;
    if (!n) {
      const vh = (typeof window !== "undefined" && window.innerHeight) || 0;
      for (const x of sh.board.querySelectorAll(ANCHORS)) {
        if (x.hasAttribute("data-cfb-sec") && x.querySelector(ANCHORS.replace(",[data-cfb-sec]", ""))) continue; // a section's own rows anchor better
        const r = topOf(x); if (!r || !r.height) continue;
        if (r.bottom > 0 && r.top < vh) { n = x; break; }
      }
    }
    const r = topOf(n);
    return n && r ? { n, key: keyOf(n), top: r.top } : null;
  }
  function keepAnchor(k) {
    if (!k || typeof window === "undefined" || typeof window.scrollBy !== "function") return;
    let n = k.n.isConnected ? k.n : null;
    if (!n) for (const x of sh.board.querySelectorAll(ANCHORS)) if (keyOf(x) === k.key) { n = x; break; }
    const r = topOf(n);
    if (!r || (!r.height && !r.top)) return;
    const d = Math.round(r.top - k.top);
    if (d) window.scrollBy(0, d);
  }
  CF.boardAnchor = anchorNow;
  CF.boardKeep = keepAnchor;
  function attnItem(c, s) {
    const b = CF.block(c.block), a = CF.attentionOf(c);
    if (!a) return null;
    const r = a.resolve;
    let res;
    if (r.kind === "retry") res = el("button", { type: "button", class: "pri", "data-cf-cmd": "retry", "data-cf-column": c.column, "data-cfb-resolve": "retry", title: r.does, text: r.label });
    else if (r.kind === "go") res = el("button", { type: "button", class: "pri", "data-cf-cmd": "go", "data-cf-column": c.column, "data-cfb-resolve": "go", title: r.does, text: r.label });
    // 1.5.166: a round Evani.app never received: Run again (view/commands.js CF.againBtn) makes a new one.
    else if (r.kind === "again" && typeof CF.againBtn === "function") { res = CF.againBtn(c.column, { class: "pri" }); res.setAttribute("data-cfb-resolve", "again"); againWords(res, r.label); }
    else if (r.kind === "open") res = el("button", { type: "button", class: "pri", "data-cfb-open": c.column, "data-cfb-resolve": "open", title: r.does, text: r.label });
    // 1.5.156: a duplicate column (alias-id) is offered Remove (view/commands.js asks once more on the button), never a retry.
    else if (r.kind === "remove") res = el("button", { type: "button", class: "pri", "data-cf-cmd": "column.remove", "data-cf-column": c.column, "data-cf-label": r.label, "data-cfb-resolve": "remove", title: r.does, text: r.label });
    // 1.5.160: a run that ended with its round unsent: Submit is its one button (view/attention.js CF.rescueOf).
    else if (r.kind === "submit" && typeof CF.submitBtn === "function") { res = CF.submitBtn(c, true); res.setAttribute("data-cfb-resolve", "submit"); }
    else res = el("button", { type: "button", "data-cfb-check": c.column, "data-cfb-resolve": "check", title: r.does, text: r.label });
    // "Open to decide" opens the column itself, so the plain Open beside it would be the same button twice.
    const open = r.kind === "open" ? null : el("button", { type: "button", "data-cfb-open": c.column, text: "Open", title: "History, Details and every button of this column" });
    // 1.5.179: beside Resolve, Run again with changes (the draft where he picks the models, effort, rounds and goal first).
    const again2 = a.again && r.kind !== "again" && typeof CF.againBtn === "function" ? againWords(CF.againBtn(c.column, { class: "" }), "Run again with changes") : null;
    // 1.5.160: a blocked column whose round Submit can still send (once its block's cause is cleared) has Submit beside
    // its Resolve: the rescue after a block. Nowhere else on the board is Submit offered.
    const rs = r.kind !== "submit" && typeof CF.rescueOf === "function" ? CF.rescueOf(c) : null;
    const sub = rs && rs.kind === "blocked" && typeof CF.submitBtn === "function" ? CF.submitBtn(c, false) : null;
    // 1.5.172: a Rejected item's Dismiss, beside its Run again (view/commands.js: one rejection.dismiss, nothing asked).
    const dis = a.dismiss ? el("button", { type: "button", "data-cf-cmd": "rejection.dismiss", "data-cf-column": c.column, "data-cfb-dismiss": c.column, title: a.dismiss.does, "aria-label": a.dismiss.label + " " + b.name + " (column " + CF.columnNo(c.column) + ")", text: a.dismiss.label }) : null;
    return el("article", { class: "cfb-attn " + (a.needs ? "needs" : "self") + (B.mark === c.column ? " cfb-mark" : ""), "data-cfb-column": c.column, "data-cfb-needs": a.needs ? "you" : "self" },
      pair(c, s, "s"),
      el("div", { class: "cfb-at" },
        el("div", { class: "cfb-ah" }, el("div", { class: "cfb-id" }, el("b", { class: "cfb-name", text: b.name, title: b.name + " · " + c.block }), el("span", { class: "cfb-sub", text: b.styleName + " · column " + CF.columnNo(c.column) })),
          el("span", { class: "cfb-tag " + (a.needs ? "needs" : "self"), "data-cfb-tag": true, text: a.tag })),
        el("p", { class: "cfb-why", "data-cfb-why": true, text: a.why }),
        // 1.5.213: the engine's own words, whole, in smaller quieter text under the plain headline (short: in place; long: folded)
        a.headline && typeof CF.reasonDetail === "function" ? CF.reasonDetail(a.detail, a.why) : (a.detail ? el("p", { class: "cf-detail", "data-cf-detail": "short", title: a.detail, text: a.detail }) : null),
        // 1.5.198: the round's final result (Failed, with its fixes and 5 Whys); its line is the reason above, in other words
        typeof CF.resultBox === "function" ? CF.resultBox(CF.resultOf(c), "cfb-result", true, c.column) : null,
        // 1.5.204: what the root-cause repair did or found (view/attention.js CF.repairLine)
        typeof CF.repairLine === "function" && a.repair && a.repair.state !== "repairing" && a.repair.state !== "waiting" ? CF.repairLine(a.repair) : null,
        el("p", { class: "cfb-next", text: a.next }),
        el("p", { class: "cfb-does", text: r.does }),
        el("div", { class: "cfb-acts" }, open, res, again2, dis, sub, ...(typeof CF.threadBtns === "function" ? CF.threadBtns(c) : []))));
  }
  // Run again's button with the card's words (1.5.179), unless it is asking to replace the column's unsent draft.
  function againWords(b, label) {
    if (b && label && !b.hasAttribute("data-cf-replace")) { b.textContent = label; b.setAttribute("data-cf-label", label); }
    return b;
  }
  function section(key, head, sub, body, more) {
    return el("section", { class: "cfb-sec", "data-cfb-sec": key }, el("div", { class: "cfb-sh" }, el("h2", {}, el("span", { class: "cfb-led " + key }), head.t, el("small", { "data-cfb-n": key, text: head.n })), more || null), sub ? el("p", { class: "cfb-ss", text: sub }) : null, body);
  }

  // ---- filters ----
  function matches(c) {
    if (B.chip !== "all" && chipOf(c) !== B.chip) return false;
    if (B.cat && catOf(c.block) !== B.cat) return false;
    if (B.style && CF.block(c.block).style !== B.style) return false;
    if (B.q) {
      const a = CF.attentionOf(c), hay = [CF.block(c.block).name, c.block, "column " + CF.columnNo(c.column), c.line, a ? a.why : "", a && a.detail ? a.detail : "", reasonOf(c)].join(" ").toLowerCase();
      if (B.q.toLowerCase().split(/\s+/).filter(Boolean).some(w => hay.indexOf(w) < 0)) return false;
    }
    return true;
  }
  function sorted(list) {
    const no = c => Number(CF.columnNo(c.column)) || 0;
    const by = {
      priority: (a, b) => (ORDER[placeOf(a)] - ORDER[placeOf(b)]) || ((CF.attentionOf(b) || {}).needs ? 1 : 0) - ((CF.attentionOf(a) || {}).needs ? 1 : 0) || no(a) - no(b),
      name: (a, b) => CF.block(a.block).name.localeCompare(CF.block(b.block).name) || no(a) - no(b),
      column: (a, b) => no(a) - no(b),
      score: (a, b) => ((lastScore(b) || { v: -1 }).v - (lastScore(a) || { v: -1 }).v) || no(a) - no(b)
    }[B.sort] || ((a, b) => no(a) - no(b));
    return list.slice().sort(by);
  }
  const opts = (sel, list, now) => { sel.replaceChildren(...list.map(x => el("option", { value: x[0], text: x[1] }))); sel.value = list.some(x => x[0] === now) ? now : list[0][0]; return sel.value; };

  // ---- the shell ----
  let sh = null, F = {}, listed = "";
  function mount(shell) {
    sh = shell;
    const doc = document;
    if (doc.head && !doc.head.querySelector("[data-cfb-css]")) { const css = doc.createElement("link"); css.rel = "stylesheet"; css.setAttribute("rel", "stylesheet"); css.href = "view/board.css"; css.setAttribute("href", "view/board.css"); css.setAttribute("data-cfb-css", ""); doc.head.appendChild(css); }
    sh.root.classList.add("cfb");
    // Drafts are drawn here (view/drafts.js CF.draftCard), never at the front of the old row, whichever file loads first.
    CF.draftsMounted = false;
    // The views: Workshop (there) and Library, the only two; Build your own scene and Tree move top right.
    const tab = (v, t, tip) => el("button", { type: "button", "data-cf-show": v, title: tip, text: t });
    const ws = sh.views.querySelector('[data-cf-show="workshop"]');
    const tabs = [tab("library", "Library", "Every block with its versions on this PC and on Evani.app")];
    if (ws) ws.after(...tabs); else sh.views.append(...tabs);
    sh.views.setAttribute("aria-label", "Views");
    sh.addCol = el("button", { type: "button", class: "cfb-add", text: "+ Add column" });
    addMode();
    sh.acts = el("div", { class: "cfb-top", role: "group", "aria-label": "Add and build" }, sh.addCol);
    const scenes = sh.views.querySelector("[data-cf-scenes-open]"), tree = sh.views.querySelector("[data-cf-tree]");
    if (scenes) { scenes.classList.add("cfb-topb"); sh.acts.append(scenes); }
    if (tree) { tree.classList.add("cfb-topb"); sh.acts.append(tree); }
    sh.brand.append(sh.acts);
    // The status strip.
    const stat = (k, t) => el("div", { class: "cfb-st", "data-cfb-st": k }, el("span", {}, el("i", { class: "cfb-led " + k }), t), el("b", { "data-cfb-count": k, text: "" }));
    sh.strip = el("div", { class: "cfb-strip", role: "status", "aria-label": "The Workshop at a glance" },
      el("div", { class: "cfb-st cfb-st0" }, el("b", { text: "Workshop" }), el("span", { "data-cfb-active": true, text: "" })),
      stat("working", "Working"), stat("queued", "Queued"), stat("waiting", "Waiting"), stat("blocked", "Blocked"), stat("done", "Completed today"),
      el("div", { class: "cfb-libnote" }, el("span", { text: "Completed items are auto-moved to Library." }), el("button", { type: "button", "data-cf-show": "library", text: "View Library →" })));
    // Search and filters.
    // 1.5.212: a short placeholder that fits the box at every width; the full words are its tooltip (and the label above).
    F.q = el("input", { type: "search", placeholder: "Search items, reasons…", title: "Search items, columns, reasons…", "aria-label": "Search the Workshop (items, columns, reasons)", "data-cfb-q": true });
    F.cat = el("select", { "aria-label": "Block", "data-cfb-cat": true });
    F.style = el("select", { "aria-label": "Style", "data-cfb-style": true });
    F.sort = el("select", { "aria-label": "Sort", "data-cfb-sort": true });
    opts(F.sort, [["priority", "Priority"], ["name", "Name"], ["column", "Column"], ["score", "Score"]], "priority");
    opts(F.cat, [["", "All blocks"]], ""); opts(F.style, [["", "All styles"]], "");
    F.chips = el("div", { class: "cfb-chips", role: "group", "aria-label": "Show" }, ...CHIPS.map(k => el("button", { type: "button", "data-cfb-chip": k, "aria-pressed": String(k === "all"), class: k === "all" ? "on" : "", text: chipWord(k) })));
    F.layout = el("div", { class: "cfb-lay", role: "group", "aria-label": "Layout" }, el("button", { type: "button", "data-cfb-layout": "grid", "aria-pressed": "true", class: "on", title: "Cards", text: "▦" }), el("button", { type: "button", "data-cfb-layout": "list", "aria-pressed": "false", title: "List", text: "☰" }));
    sh.filters = el("div", { class: "cfb-filters" }, el("label", { class: "cfb-q" }, F.q), el("label", {}, "Block", F.cat), el("label", {}, "Style", F.style), el("label", {}, "Sort", F.sort), F.chips, F.layout);
    // Run settings: the old tool row (Max rounds, Goal, Go all, Hold all, My items) kept as it was, under its own name.
    sh.tools.classList.add("cfb-run");
    sh.tools.setAttribute("aria-label", "Run settings");
    const head = sh.brand.parentNode;
    if (head) { head.after(sh.strip); sh.strip.after(sh.filters); }
    // The board's lanes, and the full card's panel.
    sh.cfbDrafts = el("div", { class: "cfb-drafts", "data-cfb-drafts": true });
    sh.work = el("div", { class: "cfb-work", "data-cfb-work": true });
    sh.queue = el("div", { class: "cfb-table", role: "table", "aria-label": "Queue and waiting" });
    sh.attn = el("div", { class: "cfb-attns", "data-cfb-attn": "workshop" });
    sh.boardNote = el("p", { class: "cfb-note", role: "status", hidden: true });
    // Completed: its two parts, Handed in (waiting for approval on Evani.app) and Done (the Done log).
    sh.handed = el("div", { class: "cfb-table", role: "table", "aria-label": "Handed in: waiting for Evani.app approval", "data-cfb-handed": true });
    sh.compList = el("div", { class: "cfb-comp" });
    const part = (k, t, sub, body) => el("div", { class: "cfb-part", "data-cfb-part": k }, el("h3", {}, el("span", { class: "cfb-led " + k }), t, el("small", { "data-cfb-n": k, text: "" })), el("p", { class: "cfb-ss", text: sub }), body);
    sh.board = el("section", { class: "lane cfb-board", "aria-label": "Workshop", "data-cf-view": "workshop" }, sh.boardNote,
      section("draft", { t: "Drafts", n: "" }, "Draft columns: nothing starts from here until you press Confirm on a new column, or Go on a Run again.", sh.cfbDrafts),
      section("working", { t: "Working Now", n: "" }, "Being made or under review.", sh.work),
      section("queue", { t: "Queue / Waiting", n: "" }, "Ready to run, or waiting for a place, a helper, a reference or your Go.", sh.queue),
      section("blocked", { t: "Blocked", n: "" }, "Blocked, or ended without sending: each says whether it needs you or clears by itself. Submit is offered only here.", sh.attn),
      section("completed", { t: "Completed", n: "" }, "Sent to Evani.app or finished: nothing more runs for these until you press Run again.",
        el("div", { class: "cfb-parts" },
          part("handed", "Handed in", HANDED_WORDS + ". Evani.app confirmed it is in its approval queue.", sh.handed),
          part("done", "Done", "Approved and live, or nothing more to send. A click opens the block in the Tree.", sh.compList))));
    // 1.5.203: until the first reading is in, the board is its loading placeholder in the final page's shape: the strip's
    // counts as bars, the column area as cards, Activity as lines. No group heading or description shows while nothing is
    // known (the owner, 7 Dec 2026: "it first looks like this, before it goes into its final view"); paint() takes it away.
    sh.root.classList.add("cfb-loading");
    for (const sec of sh.board.querySelectorAll(".cfb-sec")) sec.hidden = true;
    const bar = cls => el("i", { class: "cfb-skb" + (cls ? " " + cls : "") });
    const skCard = () => el("div", { class: "cfb-skc" }, el("div", { class: "cfb-skp" }, bar("cfb-skpic"), bar("cfb-skpic")), bar("cfb-skw"), bar("cfb-skm"), bar("cfb-sks"));
    sh.skel = el("div", { class: "cfb-skel", role: "status", "aria-label": "Loading the Workshop", "aria-busy": "true" },
      el("div", { class: "cfb-skh" }, bar("cfb-skt"), bar("cfb-sks")), el("div", { class: "cfb-skg" }, skCard(), skCard(), skCard()));
    sh.board.insertBefore(sh.skel, sh.boardNote.nextSibling);
    sh.lib = el("div", { class: "cfb-lib" });
    sh.library = el("section", { class: "lane cfb-board", "aria-label": "Library", "data-cf-view": "library", hidden: true },
      section("library", { t: "Library", n: "" }, "Every block with its version on this PC and on Evani.app.", sh.lib));
    // The original Columns lane becomes the panel that shows one column's full card.
    sh.workshop.removeAttribute("data-cf-view");
    // one card at a time, as wide as the panel: the old row's own list layout (workshop.css .cols.wslist)
    sh.cols.classList.add("wslist");
    sh.workshop.hidden = false;
    sh.drawerT = el("b", { text: "" });
    sh.drawer = el("div", { class: "cfb-drawer", role: "dialog", "aria-label": "Column", hidden: true },
      el("div", { class: "cfb-dh" }, sh.drawerT, el("button", { type: "button", "data-cfb-close": true, "aria-label": "Close", text: "✕ Close" })), sh.workshop);
    sh.main.insertBefore(sh.board, sh.main.firstChild);
    sh.board.after(sh.library);
    sh.root.append(sh.drawer);
    // The side: Activity, then the full log behind View full history; a Done log there moves to Completed's Done part.
    const done = sh.doneBox || sh.side.querySelector(".cf-done");
    if (done) { sh.compList.append(done); sh.compHasLog = true; }
    const logNodes = Array.from(sh.side.children);
    sh.act = el("div", { class: "cfb-actv", "data-cfb-activity": true });
    sh.histBtn = el("button", { type: "button", class: "cfb-hb", "data-cfb-hist": true, "aria-expanded": "false", text: "View full history →" });
    sh.hist = el("div", { class: "cfb-hist", hidden: true }, ...logNodes);
    sh.side.classList.add("cfb-side");
    sh.side.setAttribute("aria-label", "Activity");
    sh.side.replaceChildren(el("h2", {}, el("span", { class: "wsh2t", text: "Activity" })), sh.act, sh.histBtn, sh.hist);
    // 1.5.203: Activity's lines while loading (paint() draws the real ones over them)
    sh.act.replaceChildren(...[0, 1, 2].map(() => el("div", { class: "cfb-ag cfb-skag", "aria-hidden": "true" }, bar("cfb-skt"), bar("cfb-skw"), bar("cfb-skm"))));
    sh.histBtn.hidden = true;
    // Clicks that only look (they send nothing); a command button is commands.js's.
    sh.root.addEventListener("click", e => {
      const t = e.target && e.target.closest ? e.target : null;
      if (!t) return;
      const o = t.closest("[data-cfb-open]");
      if (o) {
        // 1.5.176: "Researched: N sources" opens the full card with its list open (view/cards.js CF.foldOpen).
        if (o.getAttribute("data-cfb-fold") && typeof CF.foldOpen === "function") CF.foldOpen(o.getAttribute("data-cfb-open"), o.getAttribute("data-cfb-fold"));
        return open(o.getAttribute("data-cfb-open"));
      }
      if (t.closest("[data-cfb-close]")) return open(null);
      const k = t.closest("[data-cfb-check]"); if (k) { CF.say(""); return CF.read(); }
      const ch = t.closest("[data-cfb-chip]"); if (ch) { B.chip = ch.getAttribute("data-cfb-chip"); return draw(); }
      const ly = t.closest("[data-cfb-layout]"); if (ly) { B.list = ly.getAttribute("data-cfb-layout") === "list"; return draw(); }
      if (t.closest("[data-cfb-hist]")) { B.hist = !B.hist; return draw(); }
      const lb = t.closest("[data-cfb-tree]"); if (lb) return toTree(lb.getAttribute("data-cfb-tree"));
    });
    // 1.5.179: the row's model and effort lists (seatPick); leaving one draws its row again with what the column keeps.
    sh.root.addEventListener("change", e => {
      const p = e.target && e.target.closest ? e.target.closest(PICKS) : null; if (p) pickDone(p);
      const t = e.target && e.target.closest ? e.target.closest("[data-cfb-seat-field]") : null; if (t) seatPicked(t);
    });
    sh.root.addEventListener("focusout", e => {
      const p = e.target && e.target.closest ? e.target.closest(PICKS) : null; if (p) pickDone(p);
      const t = e.target && e.target.closest ? e.target.closest("[data-cfb-seat-field]") : null; if (t) setTimeout(draw, 0);
    });
    // 1.5.191: a drop-down he presses (or opens from the keyboard) may be open until he picks, leaves it or presses Escape.
    sh.root.addEventListener("mousedown", e => { const p = e.target && e.target.closest ? e.target.closest(PICKS) : null; if (p) { B.pick = p; B.pickAt = Date.now(); } });
    sh.root.addEventListener("keydown", e => {
      const p = e.target && e.target.closest ? e.target.closest(PICKS) : null; if (!p) return;
      if (e.key === "Escape" || e.key === "Tab" || (e.key === "Enter" && B.pick === p)) return pickDone(p);
      if (e.key === " " || e.key === "Enter" || e.key === "F4" || (e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp"))) { B.pick = p; B.pickAt = Date.now(); }
    });
    // 1.5.191: his pointer over the list holds its order (held); leaving it lets it catch up.
    for (const box of [sh.queue, sh.handed]) {
      box.addEventListener("pointerenter", () => { B.over = true; });
      box.addEventListener("pointerleave", () => { B.over = false; if (!held()) setTimeout(draw, 0); });
    }
    F.q.addEventListener("input", () => { B.q = String(F.q.value || "").trim(); draw(); });
    F.cat.addEventListener("change", () => { B.cat = F.cat.value; draw(); });
    F.style.addEventListener("change", () => { B.style = F.style.value; draw(); });
    F.sort.addEventListener("change", () => { B.sort = F.sort.value; draw(); });
    if (typeof document.addEventListener === "function") document.addEventListener("keydown", e => { if (e && e.key === "Escape" && B.open) open(null); });
    listed = "";
    rows.clear(); cards.clear(); sh.qHead = null; sh.qNone = null; sh.hHead = null; sh.hNone = null; sh.wNone = null; sh.aNone = null;
    B.over = false; B.pick = null;
    // the board keeps the owner's place itself (keepAnchor); the browser's own anchoring would move it a second time
    if (sh.root.style) sh.root.style.overflowAnchor = "none";
  }
  // Add column: a draft column (view/drafts.js, its cmd "draft.add") when this tab has drafts; else the old Add column,
  // with the block and style picked under Run settings. Neither starts anything.
  function addMode() {
    const drafts = typeof CF.draftCard === "function";
    sh.addCol.setAttribute("data-cf-cmd", drafts ? "draft.add" : "column.add");
    // 1.5.177: Add column opens the Catalogue tree to pick the item (view/tree.js CF.pickInTree).
    const tree = drafts && typeof CF.pickInTree === "function";
    sh.addCol.title = tree ? "Opens the tree: pick an item (right-click it, or Work on this in its details) and it gets a draft column here. Pick its models on the draft; nothing starts until you confirm it." : drafts ? "Adds a draft column: pick its block, style and models in it. It doesn't start until you confirm it." : "Adds a column for the block and style picked under Run settings. It doesn't start it: press Go on its card.";
    sh.root.classList.toggle("cfb-drafts-on", drafts);
  }
  function open(column) {
    B.open = column || null;
    if (!B.open) B.mark = "";
    draw();
    if (B.open && sh.drawer.scrollTop !== undefined) sh.drawer.scrollTop = 0;
  }
  function toTree(key) {
    if (typeof CF.openInTree === "function") return CF.openInTree(key);
    if (typeof openTreeFromHeader === "function") { try { openTreeFromHeader(); } catch (e) { /* the tree is not loaded */ } }
  }
  // The Tree's "View in Workshop" (view/tree.js): the column's place on the board, marked.
  CF.focusColumn = function (no) {
    const s = CF.state; if (!s || !sh) return false;
    const c = (s.columns || []).find(x => CF.columnNo(x.column) === String(no));
    if (!c) return false;
    const st = CF.statusOf(c);
    B.chip = "all"; B.q = ""; B.cat = ""; B.style = ""; if (F.q) F.q.value = ""; if (F.cat) F.cat.value = ""; if (F.style) F.style.value = "";
    B.mark = c.column;
    CF.show("workshop");
    draw();
    // a finished column: its entry in Completed's Done part, marked
    if (st === "done" && typeof CF.showDone === "function" && CF.showDone(c.column)) return true;
    const n = sh.root.querySelector('[data-cfb-column="' + c.column + '"]');
    if (n && n.scrollIntoView) n.scrollIntoView({ block: "center" });
    return true;
  };
  // 1.5.159: Run again's draft (view/commands.js): the Workshop shows it, marked, even from the Completed chip or an open
  // column; it is drawn when Evani.App's "the state changed" brings it, so the mark waits for it.
  // 1.5.185: when nothing else on the board changes (no chip, open card or mark to put back), only the drafts are drawn
  // again: Work on this's card shows at once, without painting every column.
  CF.showDraft = function (id) {
    if (!sh || !id) return false;
    const full = B.chip === "completed" || !!B.open || !!B.mark;
    if (B.chip === "completed") B.chip = "all";
    B.draft = String(id);
    B.open = null; B.mark = "";
    CF.show("workshop");
    if (full) draw(); else CF.paintDrafts();
    return true;
  };
  CF.paintDrafts = function () { if (sh && CF.state) { drawDrafts(CF.state); markDraft(); } };
  // The Drafts section (view/drafts.js draws each card): the reading's drafts and Work on this's on their way (CF.draftList).
  function drawDrafts(s) {
    const dr = typeof CF.draftList === "function" ? CF.draftList(s) : Array.isArray(s.drafts) ? s.drafts : [];
    const drSec = sh.cfbDrafts.parentNode;
    const setN = (sec, t) => { for (const n of sh.root.querySelectorAll('[data-cfb-n="' + sec + '"]')) n.textContent = t; };
    // 1.5.161: a draft's card is drawn again only when it changes (view/drafts.js CF.draftNodes): redrawn on every "the
    // state changed", a model list the owner had open went away under his pointer (column 120's Designer pick).
    if (typeof CF.draftNodes === "function" && typeof CF.placeDrafts === "function" && dr.length) { CF.placeDrafts(sh.cfbDrafts, CF.draftNodes(dr, s)); drSec.hidden = false; setN("draft", dr.length + (dr.length === 1 ? " draft" : " drafts")); }
    else if (typeof CF.draftCard === "function" && dr.length) { sh.cfbDrafts.replaceChildren(...dr.map(d => { try { return CF.draftCard(d, s); } catch (e) { return el("div", { class: "notice", text: "This draft could not be drawn" }); } }).filter(Boolean)); drSec.hidden = false; setN("draft", dr.length + (dr.length === 1 ? " draft" : " drafts")); }
    else { sh.cfbDrafts.replaceChildren(); drSec.hidden = true; }
    // the Completed chip shows Completed alone (the drafts are not started, so never completed)
    if (B.chip === "completed") drSec.hidden = true;
  }
  function markDraft() {
    if (!B.draft) return;
    const n = sh.cfbDrafts.querySelector('[data-cf-draft-id="' + B.draft.replace(/["\\]/g, "") + '"]');
    if (!n) return;
    for (const x of sh.cfbDrafts.querySelectorAll(".cfb-mark")) x.classList.remove("cfb-mark");
    n.classList.add("cfb-mark");
    B.draft = "";
    if (n.scrollIntoView) n.scrollIntoView({ block: "nearest" });
  }
  // 1.5.158: the views are Workshop and Library (and a part's own, such as scenes). A view that is no longer there (the
  // old Attention or Completed, from a page or a part that still asks for it) opens the Workshop, never a blank page:
  // Attention with the unfiltered list, Completed with the Completed chip.
  const show0 = CF.show;
  if (typeof show0 === "function") CF.show = function (view) {
    let v = String(view || "workshop");
    if (v === "attention" || v === "completed") { B.chip = v === "completed" ? "completed" : "all"; v = "workshop"; }
    const sh0 = CF.shell;
    if (sh0 && sh0.root && !sh0.root.querySelector('[data-cf-view="' + v.replace(/["\\]/g, "") + '"]')) v = "workshop";
    const r = show0.call(this, v);
    if (sh && view !== v) draw();
    return r;
  };
  if (CF.view === "attention" || CF.view === "completed") { B.chip = CF.view === "completed" ? "completed" : "all"; CF.view = "workshop"; }

  // 1.5.191: every drawing keeps what the owner is looking at where it is on the screen (anchorNow, keepAnchor).
  // 1.5.200: a press on its way stays pressed on whatever was drawn again (view/state.js CF.pressMark)
  function draw() { if (!CF.state) return; const k = anchorNow(); paint(CF.state); if (typeof CF.pressMark === "function") CF.pressMark(); keepAnchor(k); }
  function paint(s) {
    if (!sh) return;
    // a drop-down he may have open: nothing is drawn until he is out of it (pickDone draws then)
    if (pickOpen()) { late = true; return; }
    late = false;
    // 1.5.203: the first reading is in: the loading placeholder goes (the sections are shown below, as always)
    if (sh.skel) { sh.skel.remove(); sh.skel = null; sh.root.classList.remove("cfb-loading"); sh.histBtn.hidden = false; }
    // live: the columns still at work or waiting to be; handed in and done ones are in Completed
    if (CHIPS.indexOf(B.chip) < 0) B.chip = "all";
    const all = s.columns || [], live = all.filter(c => chipOf(c) !== "completed");
    const by = k => live.filter(c => placeOf(c) === k);
    const done = all.filter(c => placeOf(c) === "done");
    const handedAll = all.filter(c => placeOf(c) === "handed");
    // the filter lists: the blocks' kinds and styles in use
    const cats = [...new Set(all.map(c => catOf(c.block)))].sort(), styles = new Map();
    for (const c of all) { const b = CF.block(c.block); if (b.style) styles.set(b.style, b.styleName); }
    const sig = JSON.stringify([cats, [...styles]]);
    if (sig !== listed) { listed = sig; B.cat = opts(F.cat, [["", "All blocks"]].concat(cats.map(x => [x, x])), B.cat); B.style = opts(F.style, [["", "All styles"]].concat([...styles].sort((a, b) => a[1].localeCompare(b[1]))), B.style); }
    // the strip
    const doneToday = done.filter(c => { const f = typeof CF.finishedOf === "function" ? CF.finishedOf(c) : null; if (f && f.at) return today(f.at); const l = (s.log || []).filter(e => e.column === c.column).pop(); return !!l && today(l.at); }).length;
    const counts = { working: by("working").length, queued: by("queued").length, waiting: by("waiting").length, blocked: by("blocked").length, done: doneToday };
    const chipN = { all: all.length, working: counts.working, queued: counts.queued, waiting: counts.waiting, blocked: counts.blocked, completed: handedAll.length + done.length };
    for (const k of Object.keys(counts)) { const n = sh.strip.querySelector('[data-cfb-count="' + k + '"]'); if (n) n.textContent = String(counts[k]); }
    const act = sh.strip.querySelector("[data-cfb-active]");
    if (act) act.textContent = (s.gate && s.gate.hold && s.gate.hold.on ? "Hold all is on · " : counts.working ? "Active · " : "") + "working on " + counts.working + (counts.working === 1 ? " item" : " items");
    for (const b of F.chips.querySelectorAll("[data-cfb-chip]")) {
      const k = b.getAttribute("data-cfb-chip"), on = k === B.chip;
      b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on));
      b.textContent = chipWord(k) + " (" + chipN[k] + ")";
    }
    for (const b of F.layout.querySelectorAll("[data-cfb-layout]")) { const on = (b.getAttribute("data-cfb-layout") === "list") === B.list; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); }
    // the board's sections
    const shown = sorted(all.filter(matches));
    const working = shown.filter(c => placeOf(c) === "working");
    const queue = shown.filter(c => { const st = placeOf(c); return st === "queued" || st === "waiting"; });
    const blocked = shown.filter(c => placeOf(c) === "blocked");
    const handedIn = shown.filter(c => placeOf(c) === "handed");
    const setN = (sec, t) => { for (const n of sh.root.querySelectorAll('[data-cfb-n="' + sec + '"]')) n.textContent = t; };
    addMode();
    // Drafts (view/drafts.js); none: the section is not shown.
    drawDrafts(s);
    sh.work.classList.toggle("cfb-asList", B.list);
    // 1.5.191: a card is drawn again only when what it shows changed (keyed), the rest are left as they are
    const wNone = B.q || B.cat || B.style || B.chip !== "all" ? "Nothing working matches." : "Nothing is being made right now.";
    if (!sh.wNone || sh.wNone.textContent !== wNone) sh.wNone = el("p", { class: "cfb-none", text: wNone });
    const wCards = keyed("work", working, s, workCard, c => [typeof CF.seatModels === "function" ? CF.seatModels(c) : null, B.list]);
    place(sh.work, wCards.length ? wCards : [sh.wNone]);
    setN("working", working.length + (working.length === 1 ? " item" : " items"));
    const HEADS = ["Item", "Block", "Style", "Status", "Reason", "Assigned", "Actions"];
    // 1.5.179: the rows (and their header) are kept while nothing they show changed (rowNodes, place)
    sh.qHead = sh.qHead || el("div", { class: "cfb-row cfb-thead", role: "row" }, ...HEADS.map(t => el("div", { role: "columnheader", text: t })));
    sh.qNone = sh.qNone || el("p", { class: "cfb-none", text: "Nothing is queued or waiting." });
    const rowList = rowNodes(queue.concat(handedIn), s), qRows = rowList.slice(0, queue.length), hRows = rowList.slice(queue.length);
    // 1.5.191: while he is in the list it keeps its order on the screen (held, holdOrder)
    const hold = held();
    const qShown = hold ? holdOrder(sh.queue, qRows) : qRows;
    place(sh.queue, qShown.length ? [sh.qHead].concat(qShown) : [sh.qNone]);
    setN("queue", queue.length + (queue.length === 1 ? " item" : " items"));
    const attn = keyed("attn", blocked, s, attnItem, c => CF.attentionOf(c));
    sh.aNone = sh.aNone || el("p", { class: "cfb-none", text: "Nothing is blocked." });
    place(sh.attn, attn.length ? attn : [sh.aNone]);
    const needs = blocked.filter(c => (CF.attentionOf(c) || {}).needs).length;
    setN("blocked", blocked.length + (blocked.length === 1 ? " item" : " items") + (blocked.length ? " · " + needs + " need" + (needs === 1 ? "s" : "") + " you" : ""));
    // Completed, part one: handed in, its round waiting for the owner's approval on Evani.app (rows as in the queue)
    sh.hHead = sh.hHead || el("div", { class: "cfb-row cfb-thead", role: "row" }, ...HEADS.map(t => el("div", { role: "columnheader", text: t })));
    const hNone = B.q || B.cat || B.style ? "Nothing sent to Evani.app matches." : "Nothing is waiting for Evani.app approval.";
    if (!sh.hNone || sh.hNone.textContent !== hNone) sh.hNone = el("p", { class: "cfb-none", text: hNone });
    const hShown = hold ? holdOrder(sh.handed, hRows) : hRows;
    place(sh.handed, hShown.length ? [sh.hHead].concat(hShown) : [sh.hNone]);
    setN("handed", handedIn.length + (handedIn.length === 1 ? " item" : " items"));
    // Completed, part two: the Done log when view/cards.js has one (its entries follow the search and filters); else a
    // plain list of the finished columns
    const doneShown = done.filter(matches);
    if (sh.compHasLog) {
      const byId = new Map(done.map(c => [String(c.column), c]));
      let seen = 0;
      for (const li of sh.compList.querySelectorAll("[data-cf-done]")) { const c = byId.get(li.getAttribute("data-cf-done")); const ok = !c || matches(c); li.hidden = !ok; if (ok) seen++; }
      let none = sh.compList.querySelector("[data-cfb-done-none]");
      const want = done.length > 0 && seen === 0;
      if (want && !none) { none = el("p", { class: "cfb-none", "data-cfb-done-none": true, text: "Nothing finished matches." }); sh.compList.append(none); }
      if (none) none.hidden = !want;
    } else {
      const rows = sorted(doneShown).map(c => { const b = CF.block(c.block), ls = lastScore(c); return el("article", { class: "cfb-attn self", "data-cfb-column": c.column }, pair(c, s, "s"), el("div", { class: "cfb-at" }, el("div", { class: "cfb-ah" }, el("div", { class: "cfb-id" }, el("b", { class: "cfb-name", text: b.name }), el("span", { class: "cfb-sub", text: b.styleName + " · column " + CF.columnNo(c.column) + (ls ? " · " + S100().text(ls.v) : "") }))), el("p", { class: "cfb-why", text: c.line || "" }), el("div", { class: "cfb-acts" }, el("button", { type: "button", "data-cfb-open": c.column, text: "Open" }), el("button", { type: "button", "data-cfb-tree": c.block, text: "Open in Tree" }), ...(typeof CF.threadBtns === "function" ? CF.threadBtns(c) : [])))); });
      sh.compList.replaceChildren(...(rows.length ? rows : [el("p", { class: "cfb-none", text: done.length ? "Nothing finished matches." : "No column has finished yet." })]));
    }
    setN("done", doneShown.length + (doneShown.length === 1 ? " item" : " items"));
    const compN = handedIn.length + doneShown.length;
    setN("completed", compN + (compN === 1 ? " item" : " items"));
    // Library: every block with its versions
    const keys = Object.keys(s.blocks || {}).sort((a, b) => CF.block(a).name.localeCompare(CF.block(b).name));
    sh.lib.replaceChildren(...(keys.length ? keys.map(k => { const r = s.blocks[k] || {}, b = CF.block(k); const sc = x => (x ? S100().score(x.score, "") : ""); return el("article", { class: "cfb-libi", "data-cfb-block": k }, typeof CF.pics === "function" ? CF.pics(k, { size: "s", title: b.name }) : null, el("div", { class: "cfb-id" }, el("b", { class: "cfb-name", text: b.name }), el("span", { class: "cfb-sub", text: b.styleName + " · " + catOf(k) }), el("span", { class: "cfb-sub", text: (r.live ? "On Evani.app: " + sc(r.live) : "Not on Evani.app yet") + (r.local ? " · On this PC: " + sc(r.local) : "") + (r.held ? " · handed in to Evani.app" : "") })), el("button", { type: "button", "data-cfb-tree": k, text: "Open in Tree" })); }) : [el("p", { class: "cfb-none", text: "No block has a version yet." })]));
    setN("library", keys.length + (keys.length === 1 ? " block" : " blocks"));
    // Activity
    const line = (c, t, cls) => el("li", { class: cls || "" }, el("b", { text: CF.block(c.block).name }), el("span", { text: " → " + t }));
    const grp = (k, h, items) => el("div", { class: "cfb-ag", "data-cfb-ag": k }, el("h3", {}, el("i", { class: "cfb-led " + k }), h), items.length ? el("ul", {}, ...items) : el("p", { class: "cfb-none", text: "None" }));
    const nowL = by("working").map(c => { const ls = lastScore(c); return line(c, "Round " + Math.max(c.n, 1) + (c.run ? "/" + c.run.round_cap : "") + (ls ? " (" + S100().text(ls.v) + ")" : "")); });
    const waitL = by("queued").concat(by("waiting")).map(c => line(c, reasonOf(c)));
    const blockL = by("blocked").map(c => { const a = CF.attentionOf(c) || { tag: "", why: "" }; return line(c, String(a.why).indexOf(a.tag) === 0 ? a.why : a.tag + ": " + a.why, a.needs ? "bad" : ""); });
    const recent = (s.log || []).slice(-5).reverse().map(e => el("li", {}, el("time", { datetime: e.at, text: CF.when(e.at) }), el("span", { text: " " + (e.column ? "Column " + CF.columnNo(e.column) + ": " : "") + e.words })));
    sh.act.replaceChildren(grp("working", "Now", nowL), grp("queued", "Waiting / Queued", waitL), grp("blocked", "Blocked / Needs attention", blockL), grp("recent", "Recent", recent));
    sh.hist.hidden = !B.hist;
    sh.histBtn.setAttribute("aria-expanded", String(B.hist));
    sh.histBtn.textContent = B.hist ? "Hide full history" : "View full history →";
    // the full card's panel: only the opened column's card shows
    const oc = B.open ? all.find(c => c.column === B.open) : null;
    if (B.open && !oc) B.open = null;
    sh.drawer.hidden = !oc;
    sh.root.classList.toggle("cfb-open", !!oc);
    if (oc) sh.drawerT.textContent = CF.block(oc.block).name + " · column " + CF.columnNo(oc.column);
    for (const n of sh.cols.children) n.hidden = !oc || n.getAttribute("data-cf-column") !== B.open;
    // No columns: the words view/cards.js would have shown under the old row (a project without the blocks' code says where they are worked on).
    const word = all.length === 0 && sh.empty ? sh.empty.textContent : "";
    sh.boardNote.textContent = word; sh.boardNote.hidden = !word;
    if (sh.empty) sh.empty.hidden = true;
    // A chip shows only the sections it is about.
    const want = { working: ["working"], queue: ["queued", "waiting"], blocked: ["blocked"], completed: ["completed"] };
    for (const k of Object.keys(want)) { const sec = sh.board.querySelector('[data-cfb-sec="' + k + '"]'); if (sec) sec.hidden = B.chip !== "all" && want[k].indexOf(B.chip) < 0; }
    markDraft();
  }
  CF.parts.push({ mount, paint });
})();
