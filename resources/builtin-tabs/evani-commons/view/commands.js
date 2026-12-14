/* Evani.commons 1.5.128 (the clean rebuild's step T-2): the owner's clicks.
   Every button here is ONE evani.commons.cmd({ type, … }) to Evani.App and nothing else:
     Go / Run again  { type: "go", column, max_rounds, goal? }      Stop    { type: "stop", column }
     Retry           { type: "retry", column }                      Remove  { type: "column.remove", column }
     Add column      { type: "draft.add" } (1.5.153)                Hold all / Lift  { type: "hold" } / { type: "lift" }
     Dismiss         { type: "rejection.dismiss", column } (1.5.172: a Rejected item in Blocked; nothing deleted or sent)
   The flow decides what a command does (and may refuse it, in its own words, which are shown as they come). This
   file starts no helper, keeps nothing and reads nothing: after a command it waits for Evani.App's "the state
   changed", like every other change. 1.5.200: each button is its own press (view/state.js CF.press): it looks pressed on
   the click, and a click of the same press while it is on its way sends nothing.
   Which buttons a card has is a plain look-up in the column's record.
   1.5.160: Submit is only on the Blocked section's rows now, where an automatic send failed (CF.submitBtn below); the
   1.5.131 words that follow describe the command, which is unchanged.
   1.5.131 (the owner's Submit): Submit  { type: "submit", column } is on every card whose column has a round (Evani.App's
   `submit` beside the record), and is never greyed: Evani.App runs whatever the round still needs and sends it by
   itself when it passes; when it can't, its words say why and what happens next (the button's tooltip, and a line on
   the card). Under Hold all the owner's click moves that one block only.
   1.5.136 (the owner: "I do not seem to be able to press go on all"): Go all  { type: "go.all", max_rounds, goal? } in
   the header, beside Hold all / Lift: ONE cmd, and Evani.App presses Go on every stopped column (the migration stopped
   them all). One call, not a click per card, because only a fresh click of the owner counts as his.
   1.5.153 (the owner, 2026-11-25: "just add an empty column, and then we select what we want to do"): Add column
   { type: "draft.add" } asks Evani.App for one empty draft card (view/drafts.js); the block, style, models, effort,
   rounds and goal are picked on that card, and its Confirm adds the column. The header's Block and Style lists are gone
   (they sent the building-block list's own id of a catalogue material, "material:bark.oak@photoreal", which is not a
   block id, so Evani.App answered with its usage line). The Tree's own button still names its block: column.add.
   1.5.177: Add column opens the Catalogue tree; the item picked there is { type: "draft.add", block } (CF.addPicked).
   1.5.159 (the owner, 2026-11-26: "when we hit run again set that up in the workshop ready for me to press Go then i can
   change the model etc.."): Run again  { type: "draft.add", column } starts nothing. It sets the column up as a draft in
   the Workshop (view/drafts.js), filled from its last settings; the draft's Go runs it. When the column already has a
   Run again draft that hasn't been started, Evani.App says so (code "draft-exists") and the button asks once more
   ("Replace its draft?"); only that second click sends { type: "draft.add", column, replace: true }. A first Go (a column
   that never ran) and a stopped or blocked column's Go are as they were. */
(function () {
  "use strict";
  const CF = window.CF, el = CF.el;
  const RUNNING = ["check_online", "build", "review", "fold", "pack", "send"];
  const btn = (type, text, more) => el("button", Object.assign({ type: "button", "data-cf-cmd": type, text }, more || {}));

  // A card's buttons, from its record.
  // 1.5.160 (the owner, 2026-11-26: "I do not understand why we have submit buttons all submissions are automated", and
  // "Show Submit only when an automatic submit failed"): Submit is no longer on any card or row. Every run sends by
  // itself; Submit is a rescue drawn only on the item's row in the Blocked section (view/attention.js CF.rescueOf,
  // CF.submitBtn), where an automatic send failed or a block needs it.
  CF.acts = function (c) { return acts(c); };
  // 1.5.162 (the owner, relayed from Evani.Dev's chat, 2026-11-26: "we lost the see thread button please add a button to view
  // the thread"): See thread, on every Working Now card and every Queue / Waiting, Blocked, Handed in and Done row that has a
  // helper. It is not a command: one evani.threads.open(id) opens that helper's thread in Evani.App's Threads view (the old
  // card's Chat / View helper button did the same, as4.js openHelperThread). A column has no parent or job thread of its own,
  // only its two seats, so: one seat known (or both the same helper) is "See thread"; two different helpers are "Designer
  // thread" and "Reviewer thread". A column with no helper has no button. Where the host can't open threads the button rests.
  const threadsHost = () => { const E = window.evani; return !!(E && E.threads && typeof E.threads.open === "function") && (typeof threadsOpen !== "function" || threadsOpen()); };
  // A seat's helper id: kept by the record after the seat ends (a closed column still has its threads).
  const seatThread = (c, role) => { const seat = c && c.seats && c.seats[role]; return seat && typeof seat.agent === "string" ? seat.agent : ""; };
  CF.threadsOf = c => ({ author: seatThread(c, "author"), reviewer: seatThread(c, "reviewer") });
  CF.threadBtns = function (c) {
    const t = CF.threadsOf(c), no = CF.columnNo(c && c.column), ok = threadsHost();
    const one = (id, label, tip) => el("button", { type: "button", class: "cf-thread", "data-cf-thread": id, "data-cf-column": c.column, disabled: !ok, title: ok ? tip : "Needs an Evani.App update to open threads", text: label });
    if (t.author && t.reviewer && t.author !== t.reviewer) return [
      one(t.author, "Designer thread", "Opens column " + no + "’s Designer thread in Threads"),
      one(t.reviewer, "Reviewer thread", "Opens column " + no + "’s Reviewer thread in Threads")];
    const id = t.author || t.reviewer;
    return id ? [one(id, "See thread", "Opens column " + no + "’s helper thread in Threads")] : [];
  };
  async function openThread(id) {
    if (!id || !threadsHost()) return;
    try { await window.evani.threads.open(id); } catch (e) { CF.say("Couldn’t open the helper’s thread: " + String((e && e.message) || e).slice(0, 160)); }
  }
  // The Blocked section's Submit: the same one cmd { type: "submit", column } as before, with Evani.App's own words.
  CF.submitBtn = function (c, main) {
    return btn("submit", "Submit", Object.assign({ "data-cf-column": c.column, title: String((c.submit && c.submit.words) || "Checks the round again and sends it if it passes the rules") }, main ? { class: "pri" } : {}));
  };
  // 1.5.180 (the owner, relayed 28 Nov 2026, of column 147's card opened from Blocked: "when you open to decide, it doesn't
  // actually give you any options ... the remove doesn't look like a button. I can't say run again. And so I could maybe
  // modify and run it again on a higher number. I can't get my own input"): the opened card offers every choice its
  // column's state allows, each a real button with its plain words beside it (`data-cf-says`, drawn by view/cards.js as
  // "Your choices"), and nothing that can't work there:
  //   Blocked, can never pass as it is     Run again with changes · Remove
  //   Blocked, a retry may clear it        Try again as it is · Run again with changes · Remove
  //   Blocked after its run ended          Run again as it is · Run again with changes · Remove
  //   Blocked as a duplicate               Remove this duplicate column
  //   Rejected by the owner on Evani.app   Run again with changes · Dismiss · Remove
  //   Not received / ended unsent          Run again with changes · Remove (Submit stays on its Blocked row, 1.5.160)
  //   Stopped                              Go on · Run again with changes (once it has a round) · Remove
  //   At work                              Stop (· Retry now while it waits)
  //   Finished or resting                  Run again with changes · Remove
  //   Never run                            Go · Remove
  // Run again with changes is CF.againBtn's draft (its models, effort, rounds, goal and his note; only its Go starts it).
  // Remove keeps its question ("Remove column N?") before anything is removed. Nothing starts or is sent by opening it.
  const says = (b, words) => { b.setAttribute("data-cf-says", words); return b; };
  // 1.5.184 (the owner's card answer, 29 Nov 2026: "Yes, go ahead" to "Can the tab send an approved round re-packed"; Bible
  // REPO-09): a block whose approved version no longer folds into the current engine can be re-packed with the same look.
  // "Re-pack on the current engine" starts it (only his click: never a helper or a timer); once it is packed, "Send the
  // re-pack" hands it in, asking once more first. Evani.App's own words (c.rebase) say what each does, or why it can't.
  function rebaseActs(c) {
    const r = c && c.rebase;
    if (!r || (RUNNING.indexOf(c.step) >= 0 && !c.stop && !c.blocked)) return [];
    const col = { "data-cf-column": c.column };
    if (r.send) return r.send.can ? [says(btn("rebase.send", "Send the re-made version", Object.assign({ class: "pri", "data-cf-label": "Send the re-made version", title: String(r.send.words) }, col)), "sends the same look, re-packed on the current engine, to Evani.app (it asks once more first). There it waits for your approval; it is never counted as a better version.")] : [];
    if (!r.can) return [];
    return [says(btn("rebase", "Re-pack on the current engine", Object.assign({ title: String(r.words) }, col)), "makes the approved version again on today’s engine with exactly the same look, so it fits in again. A trusted reviewer checks it scores no lower; nothing is sent until you press Send the re-made version.")];
  }
  // 1.5.210 (the owner, 9 Dec 2026: "Every page with a fly around"; docs/commons-fly-from-round.md): a scene whose live version
  // the owner's own Evani.App made gets "Send its fly-around page": its page is built from its own round here, checked and compared by a trusted
  // reviewer, and sent to wait for his Approve on Evani.app. Only his click (never a helper or the orchestrator); it asks once
  // more first. Evani.App's own words (c.fly_page) say what it does.
  function flyPageActs(c) {
    const f = c && c.fly_page;
    if (!f || !f.can || (RUNNING.indexOf(c.step) >= 0 && !c.stop && !c.blocked)) return [];
    return [says(btn("fly.page", "Send its fly-around page", { "data-cf-column": c.column, "data-cf-block": c.block, "data-cf-label": "Send its fly-around page", title: String(f.words) }), "builds the live version’s fly-around page from its own round on this PC and sends it to Evani.app (it asks once more first). It waits there for your approval beside its render picture.")];
  }
  function acts(c) { return [...rebaseActs(c), ...flyPageActs(c), ...actsOf(c)]; }
  function actsOf(c) {
    const col = { "data-cf-column": c.column };
    const no = CF.columnNo(c.column);
    const remove = says(btn("column.remove", "Remove", Object.assign({ title: "Takes column " + no + " off the board. It asks once more first. Its rounds and scores are kept under its block." }, col)),
      "takes column " + no + " off the board (it asks once more first). Its rounds and scores stay kept under its block.");
    const again = (main) => {
      const b = CF.againBtn(c.column, main ? {} : { class: "" });
      if (!b.hasAttribute("data-cf-replace")) { b.textContent = "Run again with changes"; b.setAttribute("data-cf-label", "Run again with changes"); }
      return says(b, "sets column " + no + " up as a draft in the Workshop: pick the Designer’s and the Reviewer’s models, the effort, how many rounds, the goal, and add your own note for the next round. Nothing starts until you press Go there.");
    };
    const at = typeof CF.attentionOf === "function" ? CF.attentionOf(c) : null;
    // 1.5.156: a blocked column's main button is what its block allows (view/attention.js CF.attentionOf): a retry only
    // when trying again can clear it, Go when its run has ended, Remove for a duplicate (alias-id); never a retry the
    // same refusal answers. Submit stays a rescue on the Blocked row only (1.5.160, the owner's rule), never on a card.
    if (c.blocked) {
      const r = at && at.resolve ? at.resolve : { kind: "retry" };
      if (r.kind === "remove") return [says(btn("column.remove", r.label, Object.assign({ class: "pri", "data-cf-label": r.label, title: r.does }, col)), "takes this duplicate column off the board (it asks once more first). Its rounds and scores stay kept under its block.")];
      // 1.5.204: a failure that would come back the same way: Repair and retry (the same command; the machine repairs first).
      if (r.kind === "retry" && r.repair) return [says(btn("retry", r.label, Object.assign({ class: "pri", "data-cf-label": r.label, title: "Finds and fixes why it fails the same way each time, then runs the step again and submits the round by itself" }, col)), "starts a helper that finds the root cause and fixes it in this project (on its own branch, tested, then merged), then runs the step again and submits the round by itself, through the usual checks."), again(false), remove];
      if (r.kind === "retry") return [says(btn("retry", "Try again as it is", Object.assign({ class: "pri", "data-cf-label": "Try again as it is", title: "Tries the step that could not go on once more, with nothing changed" }, col)), "tries the step that could not go on once more, with nothing changed."), again(false), remove];
      if (r.kind === "go") return [says(btn("go", "Run again as it is", Object.assign({ class: "pri", title: "Runs it again now with the settings it has" }, col)), "runs it again now, with the models, rounds and goal it has."), again(false), remove];
      return [again(true), remove];
    }
    if (c.stop) return [says(btn("go", "Go on", Object.assign({ class: "pri", title: "Lifts this column's stop and carries on: its round is sent by itself when it passes the rules" }, col)), "lifts the stop and carries on with the settings it has; its round is sent by itself when it passes the rules."), ...(c.n > 0 ? [again(false)] : []), remove];
    if (RUNNING.indexOf(c.step) >= 0) {
      const stop = says(btn("stop", "Stop", Object.assign({ title: "Nothing new starts for this column. A helper already at work finishes its turn; nothing is lost." }, col)), "nothing new starts for this column; a helper already at work finishes its turn, and nothing is lost.");
      return c.wait && c.wait.reason !== "held" ? [says(btn("retry", "Retry now", Object.assign({ title: "Tries the waiting step now instead of at its time" }, col)), "tries the waiting step now instead of at its time."), stop] : [stop];
    }
    // 1.5.172: a round the owner rejected on Evani.app: Run again with changes, or Dismiss (it deletes nothing).
    if (at && at.dismiss) return [again(true), says(btn("rejection.dismiss", at.dismiss.label, Object.assign({ title: at.dismiss.does }, col)), "clears it from Blocked. Nothing is deleted or sent; you can still run it again later."), remove];
    if (c.step === "done" || c.n > 0) return [again(true), remove];
    return [says(btn("go", "Go", Object.assign({ class: "pri", title: "Starts its first round with the Max rounds and Goal above" }, col)), "starts its first round with the Max rounds and Goal above."), remove];
  }
  // Run again (1.5.159): sets the column up as a draft in the Workshop; nothing starts until the draft's Go. While the
  // button asks whether to replace the column's unsent draft, it says so wherever it is drawn (the row is redrawn when
  // the draft is shown, so the question is kept by column, not by button).
  let replaceAsk = null;
  CF.againBtn = function (column, more) {
    const ask = replaceAsk === column, no = CF.columnNo(column);
    return btn("again", ask ? "Replace its draft?" : "Run again", Object.assign({ class: "pri", "data-cf-column": column,
      title: ask ? "Column " + no + " already has a Run again draft that hasn’t been started. Click again to replace it with a new one from the column’s last settings. Nothing starts." : "Sets column " + no + " up as a draft in the Workshop, filled from its last settings: change the models or anything else, then press Go there. Nothing starts before that." },
      ask ? { "data-cf-replace": "" } : {}, more || {}));
  };
  function unask() {
    if (replaceAsk === null) return;
    replaceAsk = null;
    for (const b of CF.shell.root.querySelectorAll('[data-cf-cmd="again"][data-cf-replace]')) { b.removeAttribute("data-cf-replace"); b.textContent = b.getAttribute("data-cf-label") || "Run again"; }
  }

  let confirming = null;
  async function sendNow(args) {
    let a;
    try { a = await window.evani.commons.cmd(args); }
    catch (e) { a = { ok: false, words: "Evani.App did not answer (" + String((e && e.message) || e).slice(0, 120) + ")" }; }
    CF.say(a && a.ok === true ? "" : (a && a.words) || "Evani.App refused that, without saying why");
    return a;
  }
  // 1.5.200 (the owner, 7 Dec 2026: "we don't want people button-vashing and hitting resolve 10 times"): each button's
  // command is its own press (view/state.js CF.press): the button looks pressed on the click itself, and a click of the
  // same press while it is on its way sends nothing (null). Before, one flag for every button dropped a click on ANOTHER
  // button without a word while one command was on its way, and the button itself showed nothing until the board changed.
  function send(args, b, opts) {
    if (!b || typeof CF.press !== "function") return sendNow(args);
    return CF.press(b, null, () => sendNow(args), opts);
  }
  // A button that asks once more goes back to its own words.
  function unconfirm() {
    if (!confirming) return;
    confirming.textContent = confirming.getAttribute("data-cf-label") || "Remove";
    confirming = null;
  }
  // Run again: one draft.add for the column. Its unsent draft is replaced only on the button's second click.
  async function again(b, column) {
    const replace = replaceAsk === column;
    unask();
    const a = await send(Object.assign({ type: "draft.add", column }, replace ? { replace: true } : {}), b, { quiet: x => x && x.code === "draft-exists" });
    if (a && a.ok === true) { if (typeof CF.showDraft === "function") CF.showDraft(a.draft); return; }
    if (a && a.code === "draft-exists") {
      replaceAsk = column;
      if (b.isConnected) { b.setAttribute("data-cf-replace", ""); b.textContent = "Replace its draft?"; }
      if (typeof CF.showDraft === "function" && a.draft) CF.showDraft(a.draft);
    }
  }
  // 1.5.211: Make new reference  { type: "reference.renew", column, confirm? }. Evani.App itself asks twice: the first click
  // is answered with its first question and a one-time answer, a second click (sending that answer) with its last check,
  // and only a third click (sending that one) makes the picture. Each answer is good for that column, once, for two
  // minutes, and only from his own click here (an agent's call is refused whatever it sends). This page only keeps the
  // answer it was given and shows which question waits. Evani.App takes an answer only a few seconds after its question
  // (ready_in: each answer is a click of its own), so the button rests that long with the question on it, then wakes.
  const renewAsks = new Map();
  CF.renewAskOf = function (column) {
    const a = renewAsks.get(column);
    if (!a) return null;
    if (Date.now() > a.until) { renewAsks.delete(column); return null; }
    return a;
  };
  CF.renewRest = function (b, a) {
    const wait = a && a.readyAt ? a.readyAt - Date.now() : 0;
    if (!b || wait <= 0) return;
    b.disabled = true;
    setTimeout(() => { if (b.isConnected && !b.hasAttribute("data-cf-press")) b.disabled = false; }, wait + 50);
  };
  const askLabel = n => n === 1 ? "Yes, make a new reference?" : "Last check: make it now?";
  async function renewRef(b, column) {
    const asked = CF.renewAskOf(column);
    // A click while this button's press is still on its way sends nothing, and keeps the answer it holds.
    if (typeof CF.pressing === "function" && CF.pressing(CF.pressKeyOf(b))) return null;
    renewAsks.delete(column);
    // The first two clicks only get Evani.App's questions, so the button is free again at once (`now`) to show the
    // question; the third makes the picture and rests the button as any command does. "Too soon" is said, not shown as
    // an error: the question stays.
    const a = await send(Object.assign({ type: "reference.renew", column }, asked ? { confirm: asked.confirm } : {}), b, Object.assign({ quiet: x => x && x.code === "ask-too-soon" }, asked && asked.ask === 2 ? {} : { now: true }));
    if (a && a.ok === true && (a.asked === 1 || a.asked === 2) && typeof a.confirm === "string") {
      const e = { ask: a.asked, confirm: a.confirm, words: String(a.words || ""), until: Date.now() + 110000, readyAt: Date.now() + Math.min(10000, Math.max(0, Number(a.ready_in) || 5500)) + 100 };
      renewAsks.set(column, e);
      if (b.isConnected) { b.textContent = askLabel(a.asked); b.title = e.words; CF.renewRest(b, e); }
      CF.say(e.words);
      return a;
    }
    if (a && a.ok === false && a.code === "ask-too-soon" && asked) {
      const e = Object.assign({}, asked, { readyAt: Date.now() + Math.min(10000, Math.max(0, Number(a.ready_in) || 1000)) + 100 });
      renewAsks.set(column, e);
      if (b.isConnected) { b.textContent = askLabel(e.ask); CF.renewRest(b, e); }
      CF.say(String(a.words || ""));
      return a;
    }
    if (b.isConnected && !b.hasAttribute("data-cf-press")) b.textContent = b.getAttribute("data-cf-label") || "Make new reference";
    if (a && a.ok === true && a.making) CF.say(String(a.words || ""));
    return a;
  }
  // Dismiss (1.5.172): one click, nothing asked (it deletes nothing). Its card goes at once; a refusal brings it back with
  // Evani.App's words, and a dismissal reads the state again so the counts follow straight away.
  async function dismiss(b, column) {
    const card = b.closest ? b.closest("[data-cfb-column]") : null;
    if (card) card.hidden = true;
    const a = await send({ type: "rejection.dismiss", column }, b);
    if (a && a.ok === true) { if (typeof CF.read === "function") CF.read(); return; }
    if (card && card.isConnected) card.hidden = false;
  }
  // Go all (1.5.190; the owner, 1 Dec 2026: "I also then went to click Go All, thinking that that would queue them up, I
  // don't think it worked"): its answer is always said, never cleared: how many columns were queued and each it skipped
  // with why (Evani.App's `started` and `skipped`), in the line above the board until the next click.
  CF.goAllWords = function (a) {
    if (!a) return "Evani.App did not answer Go all";
    const started = Array.isArray(a.started) ? a.started : null, skipped = Array.isArray(a.skipped) ? a.skipped : null;
    // An older Evani.App: its own words.
    if (!started || !skipped) return String(a.words || (a.ok === true ? "Go all: done" : "Evani.App refused Go all, without saying why"));
    const name = c => {
      const col = ((CF.state && CF.state.columns) || []).find(x => x.column === c);
      return "column " + CF.columnNo(c) + (col && col.block ? " (" + CF.block(col.block).name + ")" : "");
    };
    const head = started.length ? "Go all: " + started.length + " column" + (started.length === 1 ? "" : "s") + " queued (" + started.map(c => CF.columnNo(c)).join(", ") + ")." : "Go all started nothing.";
    const held = started.length && CF.state && CF.state.gate && CF.state.gate.hold && CF.state.gate.hold.on ? " Hold all is on, so they start once it is lifted." : "";
    if (!skipped.length) return head + held + (started.length ? "" : " " + String(a.words || "").replace(/^Go all:?\s*/, ""));
    return head + held + " Skipped " + skipped.length + ": " + skipped.map(x => name(x.column) + ", " + String(x.words || "refused")).join("; ") + ".";
  };
  async function goAll(s, b) {
    const a = await send(Object.assign({ type: "go.all" }, s), b);
    if (a) CF.say(CF.goAllWords(a));
    return a;
  }
  function runSettings() {
    const sh = CF.shell, r = Number(sh.rounds.value), g = String(sh.goal.value).trim();
    if (!Number.isInteger(r) || r < 1 || r > 100) return { words: "Max rounds is a whole number from 1 to 100" };
    if (g === "") return { max_rounds: r };
    const goal = Number(g);
    if (!(goal >= 10 && goal <= 100)) return { words: "The goal is a total from 10 to 100, or left empty for none" };
    return { max_rounds: r, goal };
  }
  function clicked(b) {
    // 1.5.155: while the records can't be read (view/state.js CF.unread) nothing is sent, even from a button drawn later.
    if (CF.unread) { if (typeof CF.rest === "function") CF.rest(CF.unread); return; }
    const type = b.getAttribute("data-cf-cmd"), column = b.getAttribute("data-cf-column");
    if (confirming && confirming !== b) unconfirm();
    if (type === "again") return again(b, column);
    unask();
    if (type === "reference.renew") return renewRef(b, column);
    if (type === "go" || type === "go.all") {
      const s = runSettings();
      if (s.words) { CF.say(s.words); return; }
      if (type === "go.all") return goAll(s, b);
      return send(Object.assign({ type, column }, s), b);
    }
    if (type === "stop" || type === "retry" || type === "submit" || type === "rebase") return send({ type, column }, b);
    if (type === "rebase.send") {
      // Asked once more on the button itself: the first click only changes its words.
      if (confirming !== b) { confirming = b; b.textContent = "Send it to Evani.app?"; return; }
      confirming = null;
      return send({ type, column }, b);
    }
    if (type === "fly.page") {
      // Asked once more on the button itself: the first click only changes its words.
      if (confirming !== b) { confirming = b; b.textContent = "Build and send it?"; return; }
      confirming = null;
      return send({ type, block: b.getAttribute("data-cf-block") }, b);
    }
    // 1.5.215: Send all fly-around pages (view/flyall.js draws it). Asked once more on the button itself, with how many; the
    // second click sends ONE fly.page.all, and Evani.App runs each item's own fly.page send in turn. Its answer is said.
    if (type === "fly.page.all") {
      if (confirming !== b) { confirming = b; b.textContent = "Send all " + (b.getAttribute("data-cf-count") || "") + " pages?"; return; }
      confirming = null;
      return send({ type }, b).then(a => { if (a && a.ok === true && a.words) CF.say(String(a.words)); return a; });
    }
    if (type === "fly.page.all.stop") return send({ type }, b);
    if (type === "rejection.dismiss") return dismiss(b, column);
    if (type === "column.remove") {
      // Asked once more on the button itself: the first click only changes its words.
      if (confirming !== b) { confirming = b; b.textContent = "Remove column " + CF.columnNo(column) + "?"; return; }
      confirming = null;
      return send({ type, column }, b);
    }
    if (type === "hold" || type === "lift") return send({ type }, b);
    if (type === "column.add") {
      // The Tree's own button names its block.
      const named = b.getAttribute("data-cf-block");
      if (named) return send({ type: "column.add", block: named }, b);
      return;
    }
    // Add column (1.5.177): the Catalogue tree opens to pick the item (view/tree.js CF.pickInTree); its Work on this asks
    // for a draft column with that item. Try again (below) names its item. Without the tree: one empty draft card, as before.
    // Nothing is added or started until the draft's Confirm.
    if (type === "draft.add") {
      const named = b.getAttribute("data-cf-block");
      if (named) return typeof CF.press === "function" ? CF.press(b, null, () => CF.addPicked(named)) : CF.addPicked(named);
      if (typeof CF.pickInTree === "function" && CF.pickInTree()) return;
      return send({ type: "draft.add" }, b);
    }
  }
  // 1.5.177 (the owner, 28 Nov 2026: "Clicking Add Column in any project should allow me to add a column from the tree"):
  // the item picked in the tree becomes a draft column in this project's Workshop, ONE cmd { type: "draft.add", block }.
  // Evani.App may first fetch its own copy of the blocks' files (a project whose folder doesn't hold them); when it can't,
  // its one plain line comes with Try again, which sends the same cmd again. An item another project works on: Evani.App's
  // words say where, and the window goes there (Evani.App does that on the owner's own click; this page only shows words).
  // 1.5.185 (the owner, 1 Dec 2026: "it takes way too long to show it here. Target should be near instant"): the draft's
  // card is drawn at once, in the same click, from what the page knows (view/drafts.js CF.draftLocal); Evani.App's answer
  // gives it its id a moment later, and the board's next reading takes its place. The item's own draft, made or on its
  // way, is shown instead of asking for a second one (two quick clicks make one draft). How long the card took is kept in
  // CF.draftTimes (the last 20: the block, ms to the card, ms to Evani.App's answer).
  const nowMs = () => (typeof performance === "object" && performance && typeof performance.now === "function" ? performance.now() : Date.now());
  CF.draftTimes = CF.draftTimes || [];
  CF.addPicked = async function (block) {
    const t0 = nowMs();
    const had = typeof CF.draftFor === "function" ? CF.draftFor(block) : null;
    if (had) {
      if (typeof CF.showDraft === "function") CF.showDraft(had.draft);
      CF.say(CF.block(block).name + " already has a draft column here: pick its models on it, then press Confirm. Nothing more was added.");
      return { ok: true, already: true, draft: had.draft };
    }
    const viaDrafts = typeof CF.draftSend === "function";
    const mine = typeof CF.draftLocal === "function" ? CF.draftLocal(block) : null;
    if (mine && typeof CF.showDraft === "function") CF.showDraft(mine.draft);
    const time = { block, shown_ms: mine ? Math.round(nowMs() - t0) : null, answer_ms: null };
    CF.draftTimes.push(time);
    if (CF.draftTimes.length > 20) CF.draftTimes.shift();
    // Only a project that has no Workshop copy yet can make Evani.App fetch the blocks' files first.
    if (!CF.state || CF.state.where === "none") CF.say("Adding a draft column for " + CF.block(block).name + "… The first time in a project, Evani.App may need a minute to get the blocks’ files.");
    // One draft command after the other (view/drafts.js), so a click while another is on its way is never dropped.
    const a = await (viaDrafts ? CF.draftSend({ type: "draft.add", block }) : send({ type: "draft.add", block }));
    time.answer_ms = Math.round(nowMs() - t0);
    const id = mine ? mine.settle(a) : null;
    if (!a) return a;
    if (a.ok === true) {
      if (a.draft && typeof CF.showDraft === "function") CF.showDraft(id || a.draft);
      else if (a.column && typeof CF.focusColumn === "function") CF.focusColumn(CF.columnNo(a.column));
      if (a.already && a.draft) CF.say(CF.block(block).name + " already has a draft column here: pick its models on it, then press Confirm. Nothing more was added.");
      else if (a.already && a.words) CF.say(a.words);
      return a;
    }
    if ((a.code === "fetch-failed" || a.code === "fetching") && CF.shell && CF.shell.note) {
      CF.shell.note.append(" ", btn("draft.add", "Try again", { class: "pri", "data-cf-block": block, title: "Asks Evani.App once more for this item’s draft column. Nothing is added until it can get the blocks’ files." }));
    }
    return a;
  };
  // A column Evani.App asked to show (state().focus: Add column took the owner here from another project), once each.
  let focused = "";
  function focusOnce(s) {
    const f = s && s.focus;
    if (!f || !f.id || f.id === focused || typeof CF.focusColumn !== "function") return;
    focused = f.id;
    CF.focusColumn(CF.columnNo(f.column));
  }

  CF.parts.push({
    mount(sh) {
      sh.rounds = el("input", { "data-cf": "rounds", type: "number", min: "1", max: "100", step: "1", "aria-label": "Max rounds for a Go" });
      sh.rounds.value = "6";
      sh.goal = el("input", { "data-cf": "goal", type: "number", min: "10", max: "100", step: "1", "aria-label": "Goal out of 100 (empty: none)" });
      sh.goal.value = "90";
      sh.holdBtn = el("span", { "data-cf": "holdbtn" });
      sh.tools.replaceChildren(
        btn("draft.add", "Add column", { class: "pri", title: "Pick the item in the tree, and it gets a draft column here: pick its models on it, then press Confirm. Nothing is added or started before that." }),
        el("span", { class: "sp" }),
        el("label", { title: "How many more rounds a Go or a Run again may run" }, "Max rounds", sh.rounds),
        el("label", { title: "A run ends early when a round reaches this total out of 100. Empty: no goal." }, "Goal", sh.goal),
        btn("go.all", "Go all", { class: "pri", title: "Presses Go on every column waiting to start (never started, or stopped), with the Max rounds and Goal here (a column with its own rounds runs those). Blocked, running and finished columns are left as they are. It says how many went and which it skipped, and why." }),
        sh.holdBtn);
      sh.root.addEventListener("click", e => {
        const th = e.target.closest("[data-cf-thread]");
        if (th) { if (!th.disabled) openThread(th.getAttribute("data-cf-thread")); return; }
        const b = e.target.closest("[data-cf-cmd]");
        if (!b || b.disabled) return;
        // 1.5.200: a press on its way takes no second click, whatever the button's own state says
        if (typeof CF.pressing === "function" && CF.pressing(CF.pressKeyOf(b))) return;
        return clicked(b);
      });
    },
    paint(s) {
      const sh = CF.shell, on = !!(s.gate && s.gate.hold && s.gate.hold.on);
      const want = on ? "lift" : "hold";
      const have = sh.holdBtn.firstChild;
      if (!have || have.getAttribute("data-cf-cmd") !== want) {
        sh.holdBtn.replaceChildren(on
          ? btn("lift", "Lift Hold all", { class: "pri", title: "Everything that waited carries on by itself, one column a minute, and sends that came due go out. Columns you stopped stay stopped: press Go all, or Go on a card." })
          : btn("hold", "Hold all", { title: "A pause: nothing new starts (helpers, adding rounds to the project, getting them ready, sending to Evani.app, retries). Helpers already at work finish their turn. When you lift it, everything carries on by itself; nothing is lost." }));
      }
      // 1.5.139: the Workshop is this project's own; with no columns of its own to make or run, Add column and Go all rest.
      const none = s.engine === false;
      for (const b of sh.tools.querySelectorAll('[data-cf-cmd="draft.add"],[data-cf-cmd="go.all"]')) {
        if (!b.hasAttribute("data-cf-title")) b.setAttribute("data-cf-title", b.title || "");
        b.disabled = none;
        b.title = none ? "This project's Workshop has no columns: its folder doesn't hold the Evani.commons blocks' code" + (s.home_name ? " (they are worked on in " + s.home_name + "'s Workshop)" : "") : b.getAttribute("data-cf-title");
      }
      confirming = confirming && confirming.isConnected ? confirming : null;
      focusOnce(s);
      // Its draft was started or closed meanwhile: Run again no longer asks.
      if (replaceAsk !== null && !((s && s.drafts) || []).some(d => d.column === replaceAsk)) unask();
    }
  });
})();
