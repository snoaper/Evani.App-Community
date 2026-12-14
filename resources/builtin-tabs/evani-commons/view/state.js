/* Evani.commons 1.5.128 (the clean rebuild's step T-1): the view's one read.
   The flow runs in Evani.App (src/main/commons/). This page only draws what evani.commons.state() answers:
     { flow, versions { core, view }, gate (Hold all, with its own words), columns[] (each with `line`, the log's last
       words for it), blocks{}, log[] }
   It reads once when it starts and once more each time Evani.App says "the state changed" (the "commons" event with
   type "state"). There is no clock here and nothing is worked out twice: a status line is the log's own sentence,
   and everything else on the screen is a plain reading of one record. Nothing is kept between two readings but the
   last answer itself, and which of the views is open.
   The other view files add their part to CF.parts: { mount(shell), paint(state) }. */
(function () {
  "use strict";
  const CF = (window.CF = window.CF || {});
  CF.state = null;   // the last good answer of state(); only read() sets it
  CF.parts = CF.parts || [];
  CF.shell = null;   // the view's own elements, by name
  CF.view = "workshop";
  // 1.5.155 (25 Nov 2026: after a restart the records stayed shut for ten minutes and the Workshop showed empty
  // Columns, Done and Log with Go all and Add column still pressable): why the board can't be trusted now, or "" when it
  // can. While it is set every button that sends a command rests and one plain line says why.
  CF.unread = "";

  // An element: el("div", { class: "x", "data-cf": "name", text: "words" }, child, child…). Words are always set as
  // text, never as markup, so nothing a record says can become part of the page.
  CF.el = function (tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const k of Object.keys(attrs || {})) {
      const v = attrs[k];
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") e.className = v;
      else if (k === "text") e.textContent = v;
      else if (k === "hidden") e.hidden = !!v;
      else if (k === "title") e.title = v;
      else if (k === "disabled") e.disabled = !!v;
      else e.setAttribute(k, v === true ? "" : String(v));
    }
    e.append(...kids.filter(x => x !== null && x !== undefined && x !== false));
    return e;
  };
  const el = CF.el;
  const two = n => String(n).padStart(2, "0");
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  // A moment as the owner's own clock shows it: "23 Nov 10:05".
  CF.when = function (iso) {
    const d = new Date(iso);
    if (!iso || isNaN(d.getTime())) return "";
    return d.getDate() + " " + MONTHS[d.getMonth()] + " " + two(d.getHours()) + ":" + two(d.getMinutes());
  };
  CF.columnNo = id => { const s = String(id || ""); return s.slice(s.lastIndexOf(":") + 1); };
  const title = s => String(s || "").split("-").filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  // 1.5.175: a style key's name is the Styles page's (evani-styles.js: "photoreal" is Cinematic Realism), never a second spelling.
  CF.styleName = st => { const m = typeof evaniStyleOf === "function" ? evaniStyleOf(st) : null; return m ? m.name : title(st); };
  // A block's key "<asset>@<style>" as a name and a style; the name is the building-block list's own when it has one.
  CF.block = function (key) {
    const s = String(key || ""), at = s.lastIndexOf("@");
    const asset = at < 0 ? s : s.slice(0, at), style = at < 0 ? "" : s.slice(at + 1);
    const nodes = (window.ASBLOCKS && window.ASBLOCKS.nodes) || {};
    let n = nodes[asset];
    // 1.5.153: a catalogue material's column is under its canonical id; its name is the list's own, by its catalogue id.
    const ids = CF.state && CF.state.block_ids;
    if (!n && ids) for (const k of Object.keys(ids)) if (ids[k] === asset && nodes[k]) { n = nodes[k]; break; }
    return { key: s, asset, style, name: (n && n.name) || title(asset), styleName: CF.styleName(style) };
  };

  // One line above the board: a refusal's words, or a read that failed. Empty words take it away.
  // A failed read's words go away with the next good read; a command's stay until the next click.
  let saidBy = "";
  CF.say = function (words, by) {
    const n = CF.shell && CF.shell.note;
    if (!n) return;
    // a refusal's words name no call of the tab's code (CF.ownerLine, below)
    if (words && typeof CF.ownerLine === "function") words = CF.ownerLine(String(words), "That didn’t go through. Nothing was changed.");
    saidBy = words ? by || "" : "";
    n.textContent = words || "";
    n.hidden = !words;
  };
  CF.show = function (view) {
    CF.view = view;
    if (!CF.shell) return;
    for (const lane of CF.shell.root.querySelectorAll("[data-cf-view]")) lane.hidden = lane.getAttribute("data-cf-view") !== view;
    for (const b of CF.shell.root.querySelectorAll("[data-cf-show]")) {
      const on = b.getAttribute("data-cf-show") === view;
      b.classList.toggle("on", on);
      if (on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
    }
  };

  // What Hold all is, for the owner: a pause. Everything held (a Go, a build, a review, a fold, a pack, a send, the heartbeat's
  // missed hand-ins) carries on by itself when it is lifted; only a column's own Stop stays.
  CF.HOLD_PLAIN = "Paused: everything carries on by itself when you lift it. Columns you stopped stay stopped.";
  function paint() {
    const s = CF.state, sh = CF.shell;
    if (!s || !sh) return;
    // 1.5.191: what the owner is looking at stays where it is on the screen through the drawing (view/board.js keeps it)
    let k = null;
    try { k = typeof CF.boardAnchor === "function" ? CF.boardAnchor() : null; } catch (e) { k = null; }
    const v = s.versions || {};
    sh.ver.textContent = "view " + (v.view || "?") + " · Evani.App " + (v.core || "?");
    const hold = s.gate && s.gate.hold && s.gate.hold.on;
    // Hold all, in the gate's own words (who set it, since when, why); only the moment is shown on the owner's clock.
    const said = (s.gate && s.gate.words) || "", at = s.gate && s.gate.hold && s.gate.hold.at;
    const who = hold && at && said.includes(at) ? said.replace(at, CF.when(at)) : said;
    // 1.5.167: Hold all is only a pause (the owner, 26 Nov 2026: "hold all is pause as soon as it is released normal process
    // resumes"), and the line says so first, in plain words; then who set it and since when, in the gate's own words.
    if (hold) sh.hold.replaceChildren(CF.el("b", { class: "cf-hold-plain", "data-cf-hold-plain": true, text: CF.HOLD_PLAIN }), CF.el("span", { class: "cf-hold-who", "data-cf-hold-who": true, text: who }));
    else sh.hold.textContent = said;
    sh.hold.title = hold ? CF.HOLD_PLAIN + " " + said : said;
    sh.hold.className = hold ? "holdline cf-hold" : "cf-hold cf-holdoff";
    // 1.5.151: a finished column is in the Done log (view/cards.js CF.finishedOf), counted there, not as a column.
    const fin = c => typeof CF.finishedOf === "function" && !!CF.finishedOf(c);
    const all = s.columns || [], cols = all.filter(c => !fin(c)), done = all.length - cols.length;
    const n = k => cols.filter(k).length;
    const working = n(c => !c.stop && !c.blocked && !c.wait && c.step !== "idle" && c.step !== "done");
    const bits = [cols.length + (cols.length === 1 ? " column" : " columns")];
    if (done) bits.push(done + " done");
    if (working) bits.push(working + " at work");
    if (n(c => !!c.wait && !c.stop && !c.blocked)) bits.push(n(c => !!c.wait && !c.stop && !c.blocked) + " waiting");
    if (n(c => !!c.stop)) bits.push(n(c => !!c.stop) + " stopped");
    if (n(c => !!c.blocked)) bits.push(n(c => !!c.blocked) + " blocked");
    sh.count.textContent = bits.join(" · ");
    for (const p of CF.parts) { try { p.paint(s); } catch (e) { CF.say("A part of the page could not be drawn (" + String((e && e.message) || e).slice(0, 120) + ")", "paint"); } }
    // 1.5.200: the presses on their way, on whatever was drawn again
    try { pressPaint(s); } catch (e) { /* the buttons stay as drawn */ }
    try { if (k && typeof CF.boardKeep === "function") CF.boardKeep(k); } catch (e) { /* the page stays as drawn */ }
  }
  CF.paint = paint;

  // The records can't be read (or not yet): every command button rests, and the board says so in plain words. The
  // first good reading takes it away (its paint draws the buttons afresh).
  const SHUT = "Evani.commons’ records can’t be opened right now, so your columns can’t be shown or started. Nothing is lost: Evani.App tries again by itself, and the board comes back on its own.";
  function rest(why, words) {
    CF.unread = why;
    const sh = CF.shell;
    if (!sh) return;
    sh.root.classList.add("cf-unread");
    // 1.5.203: the first reading on its way is not a failure: the loading placeholder says so calmly (view/board.css)
    sh.root.classList.toggle("cf-reading", why === "reading");
    // The commands' buttons and a draft card's Confirm and Close (view/drafts.js).
    for (const b of sh.root.querySelectorAll("[data-cf-cmd],[data-cf-draft]")) {
      if (!b.hasAttribute("data-cf-rest")) { b.setAttribute("data-cf-rest", b.title || ""); if (b.disabled) b.setAttribute("data-cf-rest-off", ""); }
      b.disabled = true;
      b.title = why === "reading" ? "Waits for the first reading of the board" : "Off while Evani.commons’ records can’t be opened";
    }
    if (why === "reading") return;
    if (!CF.state) { sh.empty.textContent = "Your columns show here again as soon as the records open."; sh.empty.hidden = false; }
    CF.say(SHUT, "read");
    sh.note.title = words || "";
  }
  function wake() {
    if (!CF.unread) return;
    CF.unread = "";
    const sh = CF.shell;
    if (!sh) return;
    sh.root.classList.remove("cf-unread", "cf-reading");
    sh.note.title = "";
    // Each button as it was before it rested (a draft's Confirm may wait for its picks); the paint that follows updates it.
    for (const b of sh.root.querySelectorAll("[data-cf-rest]")) {
      b.disabled = b.hasAttribute("data-cf-rest-off");
      b.title = b.getAttribute("data-cf-rest");
      b.removeAttribute("data-cf-rest");
      b.removeAttribute("data-cf-rest-off");
    }
  }
  CF.rest = rest;

  // What the owner reads is plain words or nothing (27 Nov 2026, Evani.Dev column 143: the helper host's answer to this
  // tab's code, "It is working. Send again when its result comes (evani.on("agent")).", was drawn as a column's reason).
  // The same test as Evani.App's (src/shared/commonsOwnerWords.ts): words naming a call of the bridge (its event
  // listener, its helper calls) are for the tab's code; the owner's own words naming the tab are not touched.
  const DEV = /\bevani\.(?:on|off|agents|threads|commons\.[a-z]\w*)\s*[.(]|\b(?:evani\.)?agents\.(?:send|stop|start|list|status)\b|\bevani\/[a-z]+\/[a-z]/i;
  CF.devWording = w => typeof w === "string" && DEV.test(w);
  // The words without the sentences that name the tab's code; `fallback` when nothing plain is left.
  CF.ownerLine = function (w, fallback) {
    const fb = fallback || "";
    if (typeof w !== "string") return fb;
    if (!CF.devWording(w)) return w;
    return w.split(/(?<=[.!?])\s+(?=\S)/).filter(x => !CF.devWording(x)).join(" ").trim() || fb;
  };
  const WAIT_PLAIN = { busy: "Its helper is still at work on its last turn: this step starts by itself when that turn ends", queue: "Waiting for a place: it starts by itself when one frees up", usage: "Waiting for room in the Claude bundle: it starts by itself once there is room", held: "Held: it carries on by itself when Hold all is lifted" };
  CF.plainWait = r => WAIT_PLAIN[r] || "Waiting: it carries on by itself";

  /* 1.5.173 (27 Nov 2026, the owner on Evani.Dev column 145's card: "what does this even mean 'The wait is over: the online
     check again'"; and column 143's "Round 10 of water-wave-foam@photoreal decided again … It is handed in", which read as
     sent though nothing was): every line the owner reads is said in plain words. The flow's log keeps its own sentences
     (helpers and old records read them); this one table turns them into words a reader can act on: what is happening now,
     what it waits for, and whether anything was sent to Evani.app. Step names, ids, version hashes and the flow's own
     words (fold, pack, hand-in, verdict, proof, heartbeat) never reach the page; a block's id becomes its name.
     tests/commonsFlow/viewPlainWords.test.mjs owns the list of words that must never show, and runs every sentence the
     flow can write through this table. */
  const AGAIN = {
    "the online check": "checking Evani.app again for a live version and the reference picture before starting",
    "the build": "the Designer builds it again",
    "the review": "the Reviewer scores it again",
    "the fold": "adding it to this project again (nothing is sent to Evani.app yet)",
    "the pack": "getting it ready to send again (nothing is sent to Evani.app yet)",
    "the send": "sending it to Evani.app again for approval"
  };
  const MODEL = { opus: "Opus", fable: "Fable", sonnet: "Sonnet", haiku: "Haiku", sol: "Sol", astra: "Astra", gpt: "GPT", codex: "Codex" };
  const PLAIN = [
    // Whole sentences first: the ones the owner meets most, said whole.
    // 1.5.180 (the owner, 28 Nov 2026, column 147: the card read "The orchestrator was told once: …"): that the main chat
    // was told is Evani.App's own business; the line says the reason itself, and the orchestrator is "the main chat".
    [/^The orchestrator was told once: /, ""],
    [/;?\s*the orchestrator has the details and was told once\.?$/, ". The main chat has the details."],
    [/^The wait is over: (the online check|the build|the review|the fold|the pack|the send) again$/, (m, s) => "Done waiting: " + AGAIN[s]],
    [/^(Round \d+ of \S+) decided again: it was judged against this PC’s version \w+, which can never be sent, and (?:Evani\.app has no version, so|(against Evani\.app’s live version it is)) (.*?)\.? It is handed in$/,
      (m, r, live, why) => r + " checked again, as this PC’s own version can no longer be sent: " + (live ? live + " " : "nothing is live on Evani.app, so ") + why + ". It can now be sent to Evani.app; nothing is sent yet"],
    [/^Heartbeat( \(Hold all is on: nothing was started\))?: (\d+) blocks compared with Evani\.app; (\d+) folded in, (\d+) handed in, (\d+) waiting to be handed in, (\d+) flagged$/,
      (m, hold, n, a, b, c, d) => "Compared " + n + " items with Evani.app" + (hold || "") + ": " + a + " brought in from Evani.app, " + b + " sent to Evani.app, " + c + " waiting to be sent, " + d + " need a look"],
    [/^Checking Evani\.app first: the live version, the locked reference and the claim$/, "Checking Evani.app for a live version and the reference picture before starting (and that no other PC is working on it)"],
    [/^Checked Evani\.app: the starting version, the locked reference and the certified prompt are known$/, "Checked Evani.app: it knows what to build on, the reference picture and the prompt"],
    [/: folding it into the shared working copy$/, ": adding it to this project (nothing is sent to Evani.app yet)"],
    [/: folded into the shared working copy$/, ": added to this project (not sent to Evani.app yet)"],
    [/: packing it$/, ": getting it ready to send (nothing is sent to Evani.app yet)"],
    [/: packed$/, ": ready to send (not sent to Evani.app yet)"],
    [/: packed \(a hand-in that was missed\)$/, ": ready to send, one that was missed earlier (not sent to Evani.app yet)"],
    [/: sent to Evani\.app, waiting for Evani\.app approval \(a hand-in that was missed\)$/, ": sent to Evani.app, waiting for approval there (one that was missed earlier)"],
    [/^Round (\d+) is sent( already)?: handed in, waiting for Evani\.app approval$/, (m, n, al) => "Round " + n + " was " + (al ? "already " : "") + "sent to Evani.app and waits for approval there"],
    [/, with its picture, stats and a passed dry-run pack$/, ", with its picture and stats; a test package passed its checks"],
    [/^(\S+): the live version \w+ was folded into this PC’s checkout$/, "$1: Evani.app’s live version was brought into this project"],
    [/^(\S+): live \w+; nothing here(?:; Evani\.app has a live version this PC does not hold)?$/, "$1: Evani.app has a live version that this PC doesn’t have yet"],
    [/^(\S+): live \w+; here \w+(?:; (.*))?$/, (m, b, rest) => b + ": Evani.app’s live version and this PC’s differ" + (rest ? " (" + rest + ")" : "")],
    [/^(\S+): nothing is live; nothing here$/, "$1: nothing is live on Evani.app, and this PC has no version"],
    [/^(\S+): nothing is live; here \w+(?:; (.*))?$/, (m, b, rest) => b + ": nothing is live on Evani.app; this PC has its own version" + (rest ? " (" + rest + ")" : "")],
    [/^This PC let go of (\S+)$/, "This PC is no longer working on $1"],
    [/^This PC holds (\S+)$/, "This PC is working on $1, so no other PC works on it meanwhile"],
    [/Evani\.app has no hand-in of round (\d+)/g, "Evani.app never received round $1"],
    // Who and which helper: the seats as the card names them; a helper's id is for its thread, not for reading.
    [/\s\(a[0-9a-f]{15,17}\)/g, ""],
    [/\bThe author’s helper\b/g, "The Designer’s helper"], [/\bThe reviewer’s helper\b/g, "The Reviewer’s helper"],
    [/\bThe reviewer’s turn\b/g, "The Reviewer’s turn"], [/\bThe author’s turn\b/g, "The Designer’s turn"],
    [/\bthe author\b/g, "the Designer"], [/\bThe author\b/g, "The Designer"], [/\bits author\b/g, "its Designer"], [/\bthe reviewer\b/g, "the Reviewer"],
    [/\bby sync\b/g, "by Evani.App"],
    [/\bthe orchestrator\b/g, "the main chat"], [/\bThe orchestrator\b/g, "The main chat"], [/\ban orchestrator\b/g, "a main chat"], [/\borchestrator\b/g, "main chat"], [/\btold once\b/g, "told"],
    [/without the step’s proof/g, "without saving its result"],
    // What happened to a round, said by what it means: sent to Evani.app, or not.
    [/\bdecided (?:again|once more)\b/g, "checked again"],
    [/\bIt is handed in\b/g, "It can now be sent to Evani.app; nothing is sent yet"],
    [/\bso it is handed in\b/g, "so it goes on to be sent to Evani.app"],
    [/\bNot handed in\b/g, "Not sent to Evani.app"], [/\bnot handed in\b/g, "not sent to Evani.app"],
    [/\bwaiting to be handed in\b/g, "waiting to be sent to Evani.app"],
    [/\bhanded in, waiting for Evani\.app approval\b/g, "sent to Evani.app, waiting for approval there"],
    [/\bhanded in\b/g, "sent to Evani.app"], [/\bHanded in\b(?![^.]*Evani\.app)/g, "Sent to Evani.app"],
    [/\ba hand-in that was missed\b/g, "one that was missed earlier"], [/\bthe hand-in\b/g, "the send to Evani.app"], [/\bhand-ins\b/g, "sends"], [/\bhand-in\b/g, "send"],
    // The flow's own step names.
    [/\bthe online check\b/g, "the Evani.app check"], [/\bThe online check\b/g, "The Evani.app check"], [/\bonline check\b/g, "Evani.app check"],
    [/\bThe fold of the live version\b/g, "Bringing in the live version"],
    [/\bthe fold\b/g, "adding it to this project"], [/\bThe fold\b/g, "Adding it to this project"],
    [/\bthe pack\b/g, "getting it ready to send"], [/\bThe pack\b/g, "Getting it ready to send"],
    [/\bthe send\b/g, "sending it to Evani.app"], [/\bThe send\b/g, "Sending it to Evani.app"],
    [/\bpacked again and sent again\b/g, "made ready again and sent to Evani.app again"],
    [/\bit could not be folded\b/g, "it could not be added to this project (nothing was sent)"],
    [/\bis not folded or sent\b/g, "is not added to this project and not sent to Evani.app"],
    [/\bwas folded in by the old flow\b/g, "was added to this project by the old board"],
    [/\bAn early fold of the old flow\b/g, "An early round of the old board"], [/\bthe old flow\b/g, "the old board"], [/\bThe old flow\b/g, "The old board"],
    [/\bfolds it\b/g, "adds it to this project"], [/\bfolded in\b/g, "brought in"], [/\bfolded into\b/g, "added to"], [/\bfolded\b/g, "added to this project"], [/\bfolding\b/g, "adding"], [/\bfold again\b/g, "add it again"], [/\bFold\b/g, "Adding"], [/\bfolds?\b/g, "adding"],
    [/\bdry-run pack\b/g, "test package"], [/\bpacked for\b/g, "made for"], [/\bpacked\b/g, "made ready to send"], [/\bPacked\b/g, "Made ready to send"], [/\bpacking\b/g, "getting ready to send"], [/\bpacks?\b/g, "package"],
    [/\bthe shared working copy\b/g, "this project"], [/\bworking copy\b/g, "project"], [/\bworktrees?\b/g, "working folder"],
    [/\bthis PC’s checkout\b/g, "this PC’s copy of the project"], [/\bcheckout\b/g, "copy of the project"],
    [/\bthe main branch\b/g, "this project’s main code"], [/\bmain branch\b/g, "main code"],
    [/\bthe locked reference\b/g, "the reference picture"], [/\blocked reference\b/g, "reference picture"],
    [/\bthe claim\b/g, "who is working on it"],
    [/\bHeartbeat\b/g, "Regular check"], [/\bheartbeat\b/g, "regular check"],
    [/\bThe verdict is in\b/g, "The result is in"], [/\bverdicts?\b/g, "result"], [/\bproofs?\b/g, "result"],
    // A machine's error, as far as the owner needs it.
    [/\bgit (?:worktree|working folder) failed:.*$/,"Evani.App could not prepare a working folder for it on this PC"],
    [/\bfatal: .*$/, ""],
    // Versions, commits, ids: a reader needs what they are, not their hash.
    [/\bthis PC’s version [0-9a-f]{12}\b/g, "this PC’s own version"],
    [/\b(live )?version [0-9a-f]{12}\b/g, (m, live) => (live ? "live " : "") + "version"],
    [/\s?\(?\bcommit [0-9a-f]{7,40}\b\)?/g, ""], [/\bengine [0-9a-f]{7,40}\b/g, "another engine version"],
    [/\b[0-9a-f]{12,40}\b/g, ""],
    [/\bround r_[0-9A-Za-z]{10,}\b/g, "a round"], [/\s?\b(?:run|r|cs)_[A-Za-z0-9_-]{8,}\b/g, ""],
    [/\bcheck_online\b/g, "the Evani.app check"], [/(?<![\w/.\\-])[a-z]+_[a-z][a-z_]*\b(?![\w./\\-])/g, (m) => m.replace(/_/g, " ")],
    [/\b(opus|fable|sonnet|haiku|sol|astra|gpt|codex)@(\d+(?:\.\d+)*)\b/gi, (m, f, v) => (MODEL[f.toLowerCase()] || f) + " " + v],
    // Last: a block's id is its name (the building-block list's own).
    [/\b([a-z0-9]+(?:-[a-z0-9]+)*)@([a-z]+)\b/g, (m) => CF.block(m).name],
    // Tidy what the cuts left.
    [/\(\s*\)/g, ""], [/\s+([,;:.)])/g, "$1"], [/([(])\s+/g, "$1"], [/\s{2,}/g, " "], [/[;:,]\s*$/, ""]
  ];
  // A line as the owner reads it: the table above, then any sentence still naming the tab's code goes (CF.ownerLine).
  CF.plainWords = function (w, fallback) {
    if (typeof w !== "string") return fallback || "";
    let s = w;
    for (const [re, to] of PLAIN) s = s.replace(re, to);
    return CF.ownerLine(s.trim(), fallback || "") || fallback || "";
  };
  // A composite that waits for its blocks: which of them is stopped or blocked in its own column, so the card says what
  // would let it go on (27 Nov 2026, column 145, Oceans, waited on Wave foam, whose own column was stopped).
  function partsHeld(s, c) {
    const parts = String((c.wait && c.wait.words) || "").replace(/^[^:]*:\s*/, "").split(/,\s*|;\s*and\s+|\s+and\s+/).map(x => x.trim().split(" ")[0]).filter(x => /@[a-z]+$/.test(x));
    const out = [];
    for (const p of parts) {
      const own = (s.columns || []).find(x => x && x.block === p && x.column !== c.column);
      if (own && (own.stop || own.blocked)) out.push({ name: CF.block(p).name, column: own.column, state: own.stop ? "stopped" : "blocked" });
    }
    return out;
  }
  // Every reading passes through here once, so no part of the page draws a column's or the log's words as they came.
  function plainState(s) {
    for (const c of [].concat(s.columns || [], s.tree_columns || [])) {
      if (!c) continue;
      const held = c.wait && c.wait.reason === "blocks" ? partsHeld(s, c) : [];
      const heldWords = held.map(h => h.name + "’s own column (" + CF.columnNo(h.column) + ") is " + h.state + ": start it there, and this one carries on by itself");
      // `held`: the parts it waits on whose own column can't make a version as it is (view/attention.js: "Needs you").
      if (c.wait) c.wait = Object.assign({}, c.wait, { words: CF.plainWords(c.wait.words, CF.plainWait(c.wait.reason)) + (heldWords.length ? ". " + heldWords.join(". ") : ""), held });
      // `raw`: the flow's own words, kept for the parts that read a record's ids out of them (CF.duplicateOf), never drawn.
      if (c.blocked) c.blocked = Object.assign({}, c.blocked, { raw: c.blocked.raw || c.blocked.words, words: CF.plainWords(c.blocked.words, "Its step could not go on: open it to see its history") });
      if (c.stop && typeof c.stop.why === "string") c.stop = Object.assign({}, c.stop, { why: CF.plainWords(c.stop.why, "") });
      if (c.submit && typeof c.submit.words === "string") c.submit = Object.assign({}, c.submit, { words: CF.plainWords(c.submit.words, "") });
      if (c.handin && typeof c.handin.words === "string") c.handin = Object.assign({}, c.handin, { words: CF.plainWords(c.handin.words, "") });
      if (typeof c.line === "string") c.line = CF.plainWords(c.line, c.wait ? CF.plainWait(c.wait.reason) : "");
      // A column that waits says what for on its own line too, not only the step it last entered.
      if (c.wait && c.wait.reason !== "held" && /^Done waiting\b/.test(c.line || "")) c.line = c.wait.words;
    }
    for (const e of s.log || []) if (e && typeof e.words === "string") e.words = CF.plainWords(e.words, e.type === "step.wait" ? CF.plainWait(e.data && e.data.reason) : "A step could not go on as asked");
    return s;
  }
  CF.plainState = plainState;

  // ---- Presses (1.5.200) ----
  // The owner, relayed by Evani.Dev's orchestrator on 7 Dec 2026: "I press the buttons inside of any comments
  // (Evani.commons), like go or resolve, or submit, and it's not instantaneous. We need instantaneous response, even if that
  // means it's just visual, because what we don't want is people button-vashing and hitting resolve 10 times, and that
  // causing 10 actions." So every button that starts something goes through CF.press:
  //  - on the click itself (the same frame, before anything is sent) it looks pressed: disabled, aria-busy, and short
  //    plain words such as "Sending…" in its own width (words that don't fit show as a small spinner, the words kept for
  //    screen readers and the tooltip), so nothing beside it moves;
  //  - a second click (or Enter or Space, which click a button) while it is on its way does nothing: the press is kept by
  //    its key (the command and its column, draft or block), not by the button, so a button drawn again meanwhile is drawn
  //    pressed too, and its click is refused here, not only by `disabled`;
  //  - its answer: yes keeps the pressed look until the board is drawn again from Evani.App's new state (at most
  //    PRESS_SETTLE_MS); a refusal makes the button usable again with Evani.App's words beside it;
  //  - no answer within PRESS_LOST_MS: the button is usable again as "Retry", with a plain line beside it. Pressing it asks
  //    again; Evani.App joins it to the first press if that is still on its way (src/main/commons/presses.ts), so it never
  //    acts twice;
  //  - a press Evani.App still works on (state().presses) is drawn "Still working…" after a reload of the tab, never as a
  //    fresh button and never as a dead one: it clears with the state that no longer lists it.
  const PRESS_LOST_MS = 45000, PRESS_SETTLE_MS = 4000, PRESS_ERR_MS = 60000;
  const presses = new Map(); // key -> { key, label, state: "on" | "done" | "still", remote }
  const pressErrs = new Map(); // key -> { words, retry, until }
  CF.PRESS_WORDS = { go: "Starting…", "go.all": "Starting…", stop: "Stopping…", retry: "Trying again…", submit: "Sending…", rebase: "Re-packing…", "rebase.send": "Sending…", "fly.page": "Building…", "fly.page.all": "Starting…", "fly.page.all.stop": "Stopping…", "rejection.dismiss": "Clearing…", "column.remove": "Removing…", hold: "Holding…", lift: "Lifting…", "column.add": "Adding…", "draft.add": "Adding…", again: "Setting up…", confirm: "Adding…", discard: "Closing…", save: "Saving…", send: "Sending…", build: "Building…", remove: "Removing…", start: "Starting…" };
  CF.PRESS_STILL = "Still working…";
  // A button's press key: its command and target ("cmd|go|<column>"), a draft card's button ("draft|<draft>|go"), or the
  // key a button carries itself (data-cf-press-key).
  CF.pressKeyOf = function (b) {
    if (!b || typeof b.getAttribute !== "function") return "";
    const own = b.getAttribute("data-cf-press-key");
    if (own) return own;
    const cmd = b.getAttribute("data-cf-cmd");
    if (cmd) return "cmd|" + cmd + "|" + (b.getAttribute("data-cf-column") || b.getAttribute("data-cf-block") || "");
    const what = b.getAttribute("data-cf-draft");
    const card = what && b.closest ? b.closest("[data-cf-draft-id]") : null;
    if (card) return "draft|" + card.getAttribute("data-cf-draft-id") + "|" + what;
    return "";
  };
  const attrSafe = k => String(k).replace(/["\\]/g, "");
  // The buttons a key names, wherever they are drawn now.
  function pressButtons(key) {
    const root = CF.shell && CF.shell.root;
    if (!root || !key) return [];
    const p = key.split("|");
    let sel = '[data-cf-press-key="' + attrSafe(key) + '"]';
    if (p[0] === "cmd") sel = '[data-cf-cmd="' + attrSafe(p[1]) + '"]';
    else if (p[0] === "draft") sel = '[data-cf-draft="' + attrSafe(p[2]) + '"]';
    return Array.from(root.querySelectorAll(sel)).filter(b => CF.pressKeyOf(b) === key);
  }
  function look(b, e) {
    if (!b.hasAttribute("data-cf-press")) {
      b.setAttribute("data-cf-press-words", b.textContent);
      b.setAttribute("data-cf-press-title", b.title || "");
      if (b.disabled) b.setAttribute("data-cf-press-off", "");
      // its own size, so the pressed words never move what is beside it or below it
      try { const r = typeof b.getBoundingClientRect === "function" ? b.getBoundingClientRect() : null; if (r && r.width > 0 && b.style) { b.style.boxSizing = "border-box"; b.style.width = r.width + "px"; b.style.height = r.height + "px"; } } catch (x) { /* drawn as it is */ }
    }
    b.setAttribute("data-cf-press", e.state);
    b.setAttribute("aria-busy", "true");
    b.disabled = true;
    b.textContent = e.label;
    b.title = e.label;
    b.setAttribute("aria-label", e.label);
    // the words don't fit its width: smaller words, and when even those don't fit, a small spinner (view.css); the words
    // stay for screen readers and the tooltip either way
    const over = () => typeof b.scrollWidth === "number" && typeof b.clientWidth === "number" && b.clientWidth > 0 && b.scrollWidth > b.clientWidth + 1;
    b.classList.remove("cf-press-small", "cf-press-tight");
    if (over()) { b.classList.add("cf-press-small"); if (over()) { b.classList.remove("cf-press-small"); b.classList.add("cf-press-tight"); } }
  }
  function unlook(b) {
    if (!b.hasAttribute("data-cf-press")) return;
    b.textContent = b.getAttribute("data-cf-press-words") || "";
    b.title = b.getAttribute("data-cf-press-title") || "";
    b.disabled = b.hasAttribute("data-cf-press-off") || !!CF.unread;
    if (b.style) { b.style.width = ""; b.style.height = ""; b.style.boxSizing = ""; }
    for (const k of ["data-cf-press", "data-cf-press-words", "data-cf-press-title", "data-cf-press-off", "aria-busy", "aria-label"]) b.removeAttribute(k);
    b.classList.remove("cf-press-tight", "cf-press-small");
  }
  // A refusal or a lost answer: Evani.App's words with the button (a line of its own at the end of its row), until it is
  // pressed again.
  function errAt(key) {
    const e = pressErrs.get(key);
    if (!e) return;
    if (Date.now() > e.until) { pressErrs.delete(key); return; }
    const b = pressButtons(key)[0];
    if (!b || !b.parentNode) return;
    if (e.retry && !b.hasAttribute("data-cf-press")) { if (!b.hasAttribute("data-cf-press-retry")) b.setAttribute("data-cf-press-retry", b.textContent); b.textContent = "Retry"; }
    const had = b.parentNode.querySelector('[data-cf-press-err="' + attrSafe(key) + '"]');
    if (had) { had.textContent = e.words; return; }
    // at the end of the button's row (its own line there), so no button beside it moves
    b.parentNode.appendChild(el("span", { class: "cf-press-err", role: "alert", "data-cf-press-err": key, text: e.words }));
  }
  function errClear(key) {
    pressErrs.delete(key);
    const root = CF.shell && CF.shell.root;
    if (!root) return;
    for (const n of root.querySelectorAll('[data-cf-press-err="' + attrSafe(key) + '"]')) n.remove();
    for (const b of pressButtons(key)) if (b.hasAttribute("data-cf-press-retry")) { b.textContent = b.getAttribute("data-cf-press-retry"); b.removeAttribute("data-cf-press-retry"); }
  }
  function release(e) {
    if (presses.get(e.key) !== e) return;
    presses.delete(e.key);
    for (const b of pressButtons(e.key)) unlook(b);
  }
  // Every press and every refusal on the buttons drawn now (after each drawing of the board).
  CF.pressMark = function () {
    for (const e of presses.values()) for (const b of pressButtons(e.key)) look(b, e);
    for (const k of Array.from(pressErrs.keys())) errAt(k);
  };
  // Whether a press of this key is on its way (a click now does nothing).
  CF.pressing = key => presses.has(key);
  // A press: `run` sends it and gives Evani.App's answer. Returns null for a click while the same press is on its way.
  // opts.quiet(a): a refusal that is not an error (the caller shows it its own way); opts.label: the pressed words;
  // opts.now: usable again as soon as its work ends (nothing on the board changes with it).
  CF.press = function (b, key, run, opts) {
    const o = opts || {};
    key = key || CF.pressKeyOf(b);
    if (!key) return Promise.resolve(run());
    if (presses.has(key)) return null;
    errClear(key);
    const type = key.split("|")[key.indexOf("draft|") === 0 ? 2 : 1];
    const e = { key, label: o.label || CF.PRESS_WORDS[type] || "Working…", state: "on", remote: false };
    presses.set(key, e);
    if (b) look(b, e);
    CF.pressMark();
    const lost = setTimeout(() => {
      if (presses.get(key) !== e || e.state !== "on") return;
      release(e);
      pressErrs.set(key, { words: "No answer from Evani.App yet. It may still be working: press Retry to ask again (it never runs twice).", retry: true, until: Date.now() + PRESS_ERR_MS });
      CF.pressMark();
      if (typeof CF.read === "function") CF.read();
    }, PRESS_LOST_MS);
    let p;
    try { p = Promise.resolve(run()); } catch (x) { p = Promise.reject(x); }
    return p.then(a => a, x => ({ ok: false, words: "Evani.App did not answer (" + String((x && x.message) || x).slice(0, 120) + ")" })).then(a => {
      clearTimeout(lost);
      if (presses.get(key) !== e) return a; // it was lost meanwhile: its Retry stays
      if (a && a.ok === true) {
        if (o.now) { release(e); return a; }
        e.state = "done";
        setTimeout(() => release(e), PRESS_SETTLE_MS);
        return a;
      }
      release(e);
      if (a && !(o.quiet && o.quiet(a))) { pressErrs.set(key, { words: String(a.words || "Evani.App refused that, without saying why"), retry: false, until: Date.now() + PRESS_ERR_MS }); CF.pressMark(); }
      return a;
    });
  };
  // Evani.App's own record of the presses on their way (state().presses): a reloaded tab draws them "Still working…".
  function pressKeysOf(s) {
    const out = new Set();
    for (const p of (s && Array.isArray(s.presses) ? s.presses : [])) {
      if (!p || typeof p.type !== "string") continue;
      if (/^draft\.(go|confirm|discard)$/.test(p.type) && p.draft) out.add("draft|" + p.draft + "|" + p.type.slice(6));
      else if (p.type === "draft.add" && p.column) out.add("cmd|again|" + p.column);
      else out.add("cmd|" + p.type + "|" + (p.column || p.block || ""));
    }
    return out;
  }
  function pressPaint(s) {
    const still = pressKeysOf(s);
    // a press answered here is done once the board is drawn from the state after it
    for (const e of Array.from(presses.values())) {
      if (e.state === "done") release(e);
      else if (e.remote && !still.has(e.key)) release(e);
    }
    for (const k of still) if (!presses.has(k)) presses.set(k, { key: k, label: CF.PRESS_STILL, state: "still", remote: true });
    CF.pressMark();
  }
  CF.pressPaint = pressPaint;

  // The read. Two askings at once become one after the other, never two side by side.
  let reading = null, again = false;
  CF.read = function () {
    if (reading) { again = true; return reading; }
    reading = (async () => {
      let s = null;
      do {
        again = false;
        try { s = await window.evani.commons.state(); }
        catch (e) { s = { ok: false, words: "Evani.App did not answer (" + String((e && e.message) || e).slice(0, 120) + ")" }; }
        if (s && s.ok === true && s.flow === "new") { CF.state = plainState(s); wake(); if (saidBy === "read") CF.say(""); paint(); }
        // The records themselves can't be opened: nothing on the board can be trusted or started.
        else if (s && s.code === "ledger") rest("ledger", s.words);
        else if (!CF.state) rest("unread", (s && s.words) || "");
        else CF.say((s && s.words) || "Evani.commons could not be read. What you see is the last reading.", "read");
      } while (again);
      reading = null;
      // 1.5.148: until a first good reading has landed, a failed one is tried again by itself (3, 6, then every 12 s),
      // so a busy Evani.App never leaves the board empty; after that only Evani.App's "the state changed" reads again.
      // 1.5.155: so is a reading whose records can't be opened, until they open again.
      if ((!CF.state || CF.unread) && !(s && s.ok === true)) { const ms = FIRST_AGAIN[Math.min(firstMisses++, FIRST_AGAIN.length - 1)]; setTimeout(() => { if (!CF.state || CF.unread) CF.read(); }, ms); }
      else if (s && s.ok === true) firstMisses = 0;
      return s;
    })();
    return reading;
  };
  const FIRST_AGAIN = [3000, 6000, 12000];
  let firstMisses = 0;

  CF.start = async function (root) {
    const brand = el("div", { class: "wsrow wsbrand" },
      el("b", { class: "wsname", role: "heading", "aria-level": "1", text: "Evani.commons" }),
      el("span", { class: "wsver", "data-cf": "ver" }),
      el("nav", { class: "wsviews", "aria-label": "Views", "data-cf": "views" },
        el("button", { type: "button", class: "on", "aria-current": "page", "data-cf-show": "workshop", text: "Workshop" })),
      el("span", { class: "sp" }),
      el("span", { class: "wscount", "data-cf": "count", "aria-live": "polite" }));
    const tools = el("div", { class: "wsrow wstool cf-tools", "data-cf": "tools" });
    const hold = el("div", { class: "cf-hold", "data-cf": "hold", role: "status" });
    const note = el("div", { class: "notice", "data-cf": "note", role: "alert", hidden: true });
    const cols = el("div", { class: "cols", "data-cf": "cols" });
    const empty = el("div", { class: "wsnomatch", "data-cf": "empty", role: "status", hidden: true });
    const workshop = el("section", { class: "lane", "aria-label": "Columns", "data-cf-view": "workshop" },
      el("h2", {}, el("span", { class: "wsh2t", text: "Columns" })), cols, empty);
    const side = el("aside", { class: "lane cf-side", "aria-label": "The log", "data-cf": "side" });
    const main = el("main", { class: "cf-main" }, workshop, side);
    root.replaceChildren(el("header", { class: "wsh cf-head" }, brand, tools), hold, note, main);
    CF.shell = { root, brand, views: brand.querySelector("[data-cf=\"views\"]"), tools, hold, note, cols, empty, workshop, side, main,
      ver: brand.querySelector("[data-cf=\"ver\"]"), count: brand.querySelector("[data-cf=\"count\"]") };
    root.addEventListener("click", e => {
      const b = e.target.closest("[data-cf-show]");
      if (b) CF.show(b.getAttribute("data-cf-show"));
    });
    for (const p of CF.parts) p.mount(CF.shell);
    CF.show(CF.view);
    // Until the first good reading, nothing can be sent: the buttons rest.
    rest("reading");
    if (window.evani && typeof window.evani.on === "function") window.evani.on("commons", e => (e && e.type === "state" ? CF.read() : undefined));
    // 1.5.148: the first read can take a moment (the ledger opens); until it lands the board says so, never stays blank.
    CF.say("Reading this project’s Evani.commons columns…", "read");
    return CF.read();
  };
})();
