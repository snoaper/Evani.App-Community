/* Evani.commons 1.5.153: the draft column cards (the owner, 2026-11-25: "just add an empty column, and then we select
   what we want to do, and it doesn't carry on until you select it all the way past. But we need to also make sure that
   you can select the model").
   Add column (commands.js) asks Evani.App for one empty draft ({ type: "draft.add" }); Evani.App keeps it (a reload
   finds it again, still undispatched) and this file only draws state().drafts and sends the owner's picks:
     a pick           { type: "draft.set", draft, <field>: value }     Block, Style, Designer, Reviewer, Effort, Rounds, Goal
     Confirm          { type: "draft.confirm", draft }                 greyed until block, style and both models are picked
     Close            { type: "draft.discard", draft }                 the draft is gone; nothing was added
   Confirm is the one command that adds a column (column.add, once, in Evani.App, under the block's canonical id and with
   the models picked here). Under Hold all it adds nothing: the draft says it waits, and the column comes when Hold all is
   lifted. Nothing here starts a helper or keeps anything.
   The models offered are Evani.App's own list (state().draft_models: the trusted Claude models of the helper types
   switched on in Settings, each with its efforts). The blocks are the building-block list's (blockdata.js); a catalogue
   material's id is shown as the block id Evani.App adds it under (state().block_ids).
   For another layout: CF.draftCard(draft, state) draws one card, CF.draftReady(draft, state) says what Confirm still
   needs ([] when ready), and CF.draftsMounted = false leaves the drawing of the list to that layout.
   1.5.159 (the owner, 2026-11-26: "when we hit run again set that up in the workshop ready for me to press Go then i can
   change the model etc.."): a Run again draft (d.column) is a column's next run, filled by Evani.App from its last
   settings. Its block and style are the column's (shown, not changeable), with the block's Reference and Latest
   pictures; its models, effort, rounds and goal are picked as on any draft. Its one start is Go
   { type: "draft.go", draft }, greyed until both models are picked; Close starts nothing and leaves the column as it was.
   1.5.161 (the owner's Run again on column 120, 2026-11-26: he picked Fable 5.2 "as the designer" and it ran as the
   Reviewer): the Workshop drew every draft card again on each "the state changed", several times a minute while columns
   work, so a model list he had open was taken away under his pointer and his pick went nowhere or into the list below it.
   Now a card is drawn again only when its own draft (or what it shows) changes (CF.draftNodes), the field he was in keeps
   the focus when it is (CF.placeDrafts), a pick made while another is still on its way waits for it instead of being
   dropped, and a button waits for the picks before it. The two lists say what each seat does: "Designer · builds it"
   and "Reviewer · scores it", always in that order.
   1.5.191 (the owner, 2 Dec 2026: "every single AI model that can should be available"): the Designer's list is
   state().draft_models, every model Evani.App can run for a column (Claude, the ChatGPT accounts', the model providers'
   and Evani Cloud's), one outside the trusted list marked so in plain words; the Reviewer's is state().reviewer_models,
   only trusted models (an older Evani.App without it: draft_models). Picking a paid model spends nothing.
   1.5.185 (the owner, 1 Dec 2026: "After clicking work on this in the tree for Evani Commons, it takes way too long to
   show it here. Target should be near instant"): the card was drawn only once Evani.App had made the draft AND sent the
   whole board again (every column with its history, the log, the pictures: 0.4–1.1 s on his PC, more while Evani.App is
   busy). Now Work on this draws its card at once from what the page already knows (CF.draftLocal: the block, the style,
   today's defaults, the model list of the last reading), its picks and buttons resting until Evani.App answers with the
   draft's id (a moment); the board's next reading takes its place without drawing it again. Only the drafts' own section
   is painted for it (CF.paintDrafts). What a draft is, and that nothing is added or started before Confirm, is unchanged:
   a card drawn here is only a picture of the draft Evani.App is making, and it goes when Evani.App refuses it. */
(function () {
  "use strict";
  const CF = window.CF, el = CF.el;
  if (CF.draftsMounted === undefined) CF.draftsMounted = true;
  const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
  // A new draft's defaults, as Evani.App makes it (DRAFT_DEFAULTS in src/shared/commonsMachine.ts).
  const DEFAULTS = { effort: "high", max_rounds: 6, goal: 90 };
  const NEW_WORDS = "Pick the Designer’s model, the Reviewer’s model: nothing is added or started until every pick is made and you press Confirm";

  // 1.5.185: the drafts Work on this drew before Evani.App's reading has them (CF.draftLocal), each until it does.
  const local = [];
  let localNo = 0;
  const keyOf = d => (d.asset || "") + "@" + (d.style || "");
  // The drafts to draw: the reading's, then the ones on their way that it doesn't have yet.
  CF.draftList = function (s) {
    const ds = (s && Array.isArray(s.drafts)) ? s.drafts : [];
    for (let i = local.length - 1; i >= 0; i--) if (!local[i].pending && ds.some(d => d.draft === local[i].draft)) local.splice(i, 1);
    return local.length ? ds.concat(local) : ds;
  };
  // The open new-column draft of a block ("<asset>@<style>"), made or on its way, or null.
  CF.draftFor = function (block, s) {
    return CF.draftList(s || CF.state).find(d => !d.column && keyOf(d) === String(block || "")) || null;
  };
  // Work on this's card, drawn now; `settle(answer)` keeps it under the draft's id, or takes it away when Evani.App made
  // none (a refusal, or the block's own column or draft shown instead).
  CF.draftLocal = function (block) {
    const b = String(block || ""), at = b.lastIndexOf("@");
    if (at <= 0) return null;
    const d = Object.assign({ draft: "pending-" + (++localNo), asset: b.slice(0, at), style: b.slice(at + 1), model: null, reviewer_model: null }, DEFAULTS, { confirmed: null, words: NEW_WORDS, pending: true });
    local.push(d);
    const drop = () => { const i = local.indexOf(d); if (i >= 0) local.splice(i, 1); };
    return {
      draft: d.draft,
      settle(a) {
        if (a && a.ok === true && typeof a.draft === "string" && !a.already) { d.draft = a.draft; delete d.pending; }
        else drop();
        if (typeof CF.paintDrafts === "function") CF.paintDrafts();
        return d.pending ? null : d.draft;
      }
    };
  };
  const EFFORT_NAME = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };
  const NOTE_MAX = 600; // the owner's note on a Run again draft (DRAFT_NOTE_MAX in Evani.App's commonsMachine.ts)

  // The blocks and styles a draft can pick: the building-block list's own blocks, then any block a column names.
  function lists(s) {
    const assets = new Map(), styles = new Map(); // 1.5.175: the Styles page's order (STYLES), Cinematic Realism where the page has it
    const nodes = (window.ASBLOCKS && window.ASBLOCKS.nodes) || {};
    for (const id of Object.keys(nodes)) if (nodes[id].kind !== "planned") assets.set(id, nodes[id].name || id);
    try { if (typeof STYLES !== "undefined" && Array.isArray(STYLES)) for (const x of STYLES) if (Array.isArray(x) && x[0]) styles.set(String(x[0]), String(x[1] || x[0])); } catch (e) { /* the old list is not loaded */ }
    if (!styles.size) styles.set("photoreal", "Cinematic Realism");
    for (const key of Object.keys((s && s.blocks) || {}).concat(((s && s.columns) || []).map(c => c.block))) {
      const b = CF.block(key);
      if (b.asset && !assets.has(b.asset)) assets.set(b.asset, b.name);
      if (b.style && !styles.has(b.style)) styles.set(b.style, b.styleName);
    }
    return { assets: [...assets].sort((a, b) => a[1].localeCompare(b[1])), styles: [...styles] };
  }
  // The block id Confirm adds a column under, as far as the page can tell (Evani.App works it out again on Confirm).
  function blockOf(d, s) {
    if (!d.asset || !d.style) return "";
    const ids = (s && s.block_ids) || {};
    return (ids[d.asset] || d.asset) + "@" + d.style;
  }
  const reviewerList = s => (s && Array.isArray(s.reviewer_models)) ? s.reviewer_models : s && s.draft_models;
  const modelName = (m, s) => { const r = ((s && s.draft_models) || []).concat((s && s.reviewer_models) || []).find(x => x.model === m); return r ? r.name : m ? String(m).replace(/^([a-z])/, c => c.toUpperCase()).replace("@", " ") : ""; };
  // What Confirm still needs, in the card's words ([] when it can be pressed).
  CF.draftReady = function (d, s) {
    const need = [];
    if (!d.asset) need.push("the block");
    if (!d.style) need.push("the style");
    if (!d.model) need.push("the Designer’s model");
    if (!d.reviewer_model) need.push("the Reviewer’s model");
    if (need.length) return need;
    const models = s && s.draft_models, rmodels = reviewerList(s);
    if (Array.isArray(models)) {
      for (const [m, who, list] of [[d.model, "Designer", models], [d.reviewer_model, "Reviewer", Array.isArray(rmodels) ? rmodels : models]]) {
        const r = list.find(x => x.model === m);
        if (!r) need.push(who === "Reviewer" && models.some(x => x.model === m) ? "a trusted model for the Reviewer (" + modelName(m, s) + " isn’t on the trusted list)" : "a model for the " + who + " that is switched on in Settings (" + modelName(m, s) + " isn’t)");
        else if (r.efforts.length && r.efforts.indexOf(d.effort) < 0) need.push("an effort the " + who + "’s model runs at (" + r.name + ": " + r.efforts.map(e => EFFORT_NAME[e] || e).join(", ") + ")");
      }
    }
    const b = blockOf(d, s);
    if (!d.column && b && (s.columns || []).some(c => c.block === b)) need.push("a block and style that have no column yet (" + b + " has column " + CF.columnNo((s.columns || []).find(c => c.block === b).column) + ")");
    return need;
  };

  const sel = (field, label, opts, value, none, more) => {
    const box = el("select", Object.assign({ "data-cf-draft-field": field, "aria-label": label }, more || {}));
    box.append(el("option", { value: "", text: none }), ...opts.map(x => el("option", { value: x[0], text: x[1] })));
    box.value = value == null ? "" : String(value);
    if (value != null && box.value !== String(value)) { box.append(el("option", { value: String(value), text: String(value) })); box.value = String(value); }
    return box;
  };
  // `hint`: what the seat does, under its name (the Designer builds it, the Reviewer scores it).
  const row = (label, input, note, hint) => el("label", { class: "cf-dr-row", "data-cf-dr-row": label.toLowerCase() },
    el("span", { class: "cf-dr-lab", title: hint ? label + " · " + hint : label }, label, hint ? el("small", { class: "cf-dr-hint", text: hint }) : null),
    input, note ? el("span", { class: "small cf-dr-note", text: note }) : null);

  CF.draftCard = function (d, s) {
    const l = lists(s), models = s && s.draft_models, rmodels = reviewerList(s);
    const mopts = Array.isArray(models) ? models.map(m => [m.model, m.name + (m.note ? " · " + m.note : "")]) : [];
    const ropts = Array.isArray(rmodels) ? rmodels.map(m => [m.model, m.name]) : [];
    const picked = Array.isArray(models) ? models.find(m => m.model === d.model) : null;
    const designerNote = picked && picked.why ? String(picked.why) : "";
    const ready = CF.draftReady(d, s), b = blockOf(d, s);
    const efforts = (() => {
      const own = Array.isArray(models) ? models.concat(Array.isArray(rmodels) ? rmodels : []).filter(m => m.model === d.model || m.model === d.reviewer_model).map(m => m.efforts) : [];
      const ok = own.length ? EFFORTS.filter(e => own.every(x => x.length === 0 || x.indexOf(e) >= 0)) : EFFORTS;
      return (ok.length ? ok : EFFORTS).map(e => [e, EFFORT_NAME[e] || e]);
    })();
    // 1.5.185: a card Work on this drew before Evani.App answered: everything shown, its picks and buttons resting a moment.
    const wait = !!d.pending;
    const noModels = wait ? "" : !Array.isArray(models) ? "Evani.App can’t list the models here" : models.length === 0 ? "No model is switched on for this project: switch one on in Settings" : "";
    const rounds = el("input", { type: "number", min: "1", max: "100", step: "1", "data-cf-draft-field": "max_rounds", "aria-label": "Max rounds for a Go", value: String(d.max_rounds), disabled: wait });
    rounds.value = String(d.max_rounds);
    const goal = el("input", { type: "number", min: "10", max: "100", step: "1", "data-cf-draft-field": "goal", "aria-label": "Goal out of 100 (empty: none)", disabled: wait });
    goal.value = d.goal == null ? "" : String(d.goal);
    const held = !!d.confirmed;
    // A Run again draft (1.5.159): its column's block, its pictures, and Go in place of Confirm.
    const again = !!d.column, no = again ? CF.columnNo(d.column) : "";
    // 1.5.180 (the owner, 28 Nov 2026: "I can't get my own input"): a Run again draft's own note box. What he types is kept
    // on the draft when he leaves the box (one draft.set; nothing starts or is sent to a helper), and its Go hands it to the
    // Designer of that run only, marked as his. It changes nothing about the reference picture, the prompt or the scoring.
    const noteBox = again ? el("textarea", { "data-cf-draft-field": "note", rows: "3", maxlength: String(NOTE_MAX), "aria-label": "Your note for the next round (optional)", placeholder: "What should the Designer try this time? For example: more broken stones along the edge, less grass." }) : null;
    if (noteBox) noteBox.value = d.note || "";
    const colBlock = again ? (d.asset || "") + "@" + (d.style || "") : "";
    const confirm = again
      ? el("button", { type: "button", class: "pri", "data-cf-draft": "go", disabled: ready.length > 0,
        title: ready.length ? "Pick " + ready.join(", ") + " first" : "Runs column " + no + " again on the models picked here. Nothing starts before you press it.", text: "Go" })
      : el("button", { type: "button", class: "pri", "data-cf-draft": "confirm", disabled: ready.length > 0 || held || wait,
        title: wait ? "Evani.App is making this draft: a moment" : held ? "Confirmed: it waits for Hold all to be lifted" : ready.length ? "Pick " + ready.join(", ") + " first" : "Adds the column for " + b + ". It does not start it: press Go on its card." , text: held ? "Waiting for Hold all" : "Confirm" });
    const close = el("button", { type: "button", class: "quiet", "data-cf-draft": "discard", disabled: wait, title: again ? "Closes this draft. Nothing starts, and column " + no + " stays as it was." : "Closes this draft. Nothing is added.", text: "Close" });
    const name = again ? CF.block(colBlock).name : d.asset ? (l.assets.find(x => x[0] === d.asset) || [0, CF.block(d.asset).name])[1] : "New column";
    const fixed = (label, text) => row(label, el("span", { class: "cf-dr-fixed", "data-cf-draft-fixed": label.toLowerCase(), title: "Column " + no + "’s own: another block is another column (Add column)", text }));
    // The column's own Reference and Latest pictures, as its row shows them (view/board.js pair).
    const pics = again && typeof CF.pics === "function" ? (() => {
      try {
        const c = ((s && s.columns) || []).find(x => x.column === d.column) || {}, p = ((s && s.pictures) || {})[colBlock] || {};
        const lt = [...(c.history || [])].reverse().find(r => r.picture) || null;
        const code = /@code$/.test(colBlock);
        return CF.pics(null, { reference: [c.target && c.target.reference, p.reference].filter(Boolean), latest: [lt && lt.picture, p.latest].filter(Boolean),
          none: code ? "Code item: no picture" : "No reference yet", noneLatest: code ? "Code item: no picture" : "No result yet", title: name + " · column " + no, size: "s" });
      } catch (e) { return null; }
    })() : null;
    const root = el("div", { class: "wscard cf-draft" + (again ? " cf-draft-again" : "") },
      el("div", { class: "wsc-head" }, el("div", { class: "wsc-id" },
        el("span", { class: "wsc-name", text: name, title: again ? colBlock : b || "Nothing picked yet" }),
        el("span", { class: "wsc-sub", "data-cf": "draftid", text: again ? "Column " + no + " · Run again" : b ? b + " · column number given on Confirm" : "Draft · no column number until Confirm" }))),
      pics ? el("div", { class: "cf-dr-pics" }, pics) : null,
      el("div", { class: "wsc-state" }, el("span", { class: "pill " + (held ? "max" : ""), text: again ? "Run again draft" : held ? "Confirmed, held" : "Draft" }),
        el("span", { class: "cf-line", role: "status", "data-cf-draft-line": "", title: d.words, text: d.words })),
      el("div", { class: "cf-dr-fields" },
        again ? fixed("Block", name) : row("Block", sel("asset", "Block", l.assets, d.asset, "Pick a block…", { disabled: wait })),
        again ? fixed("Style", CF.block(colBlock).styleName || d.style) : row("Style", sel("style", "Art style", l.styles, d.style, "Pick a style…", { disabled: wait })),
        row("Designer", sel("model", "Designer’s model (the helper that builds it)", mopts, d.model, wait && !mopts.length ? "Loading the models…" : "Pick the Designer’s model…", { disabled: wait || (!mopts.length && !d.model), title: designerNote || "The model of the helper that builds it" }), noModels || designerNote, "builds it"),
        row("Reviewer", sel("reviewer_model", "Reviewer’s model (the helper that scores it)", ropts, d.reviewer_model, wait && !ropts.length ? "Loading the models…" : "Pick the Reviewer’s model…", { disabled: wait || (!ropts.length && !d.reviewer_model), title: "The model of the helper that scores it: only trusted models review, so a passed round can go to Evani.app for your approval" }), null, "scores it"),
        row("Effort", sel("effort", "Effort", efforts, d.effort, "Pick an effort…", { disabled: wait })),
        row("Max rounds", rounds), row("Goal", goal, "out of 100; empty: no goal"),
        noteBox ? el("label", { class: "cf-dr-row cf-dr-noterow", "data-cf-dr-row": "note" },
          el("span", { class: "cf-dr-lab", title: "Your note · for the Designer of the next round" }, "Your note", el("small", { class: "cf-dr-hint", text: "for the Designer" })),
          noteBox,
          el("span", { class: "small cf-dr-note", text: "Optional. Only the Designer of this run reads it, marked as yours. It doesn’t change the reference picture, the prompt or how the round is scored. Kept when you leave the box; nothing starts until you press Go." })) : null),
      el("div", { class: "wsc-note", "data-cf": "draftneed", role: "status", hidden: !(ready.length && !held && !/^Pick /.test(d.words || "")) }, el("span", { class: "cf-nt", text: ready.length ? "Confirm needs " + ready.join(", ") + "." : "" })),
      el("div", { class: "wsc-acts" }, el("span", { class: "wsc-btns" }, confirm, close)));
    return el("div", { class: "col cf-draftcol", "data-cf-draft-id": d.draft }, root);
  };

  // The owner's picks and buttons: one command each, then Evani.App's "the state changed" draws it again.
  // 1.5.161: one at a time, in the order he made them. A pick made while another is on its way waits for it (it was
  // dropped, without a word); a button waits for the picks before it, so Go runs on what the card shows.
  let queue = Promise.resolve();
  const busy = new Set(); // a draft's button already on its way: a second click of it sends nothing more
  async function sendNow(args) {
    // 1.5.155: while the records can't be read (view/state.js CF.unread) a draft sends nothing either.
    if (CF.unread) { if (typeof CF.rest === "function") CF.rest(CF.unread); return { ok: false, words: "" }; }
    let a;
    try { a = await window.evani.commons.cmd(args); }
    catch (e) { a = { ok: false, words: "Evani.App did not answer (" + String((e && e.message) || e).slice(0, 120) + ")" }; }
    CF.say(a && a.ok === true ? "" : (a && a.words) || "Evani.App refused that, without saying why");
    return a;
  }
  function send(args) {
    if (CF.unread) return sendNow(args);
    const run = queue.then(() => sendNow(args));
    queue = run.catch(() => undefined);
    return run;
  }
  CF.draftSend = send;
  // 1.5.200: a draft's Go, Confirm and Close look pressed on the click itself (view/state.js CF.press), and a second click
  // of it while it is on its way sends nothing.
  function button(id, args, b) {
    const k = id + " " + args.type;
    if (busy.has(k)) return;
    busy.add(k);
    const run = () => send(args).finally(() => busy.delete(k));
    if (!b || typeof CF.press !== "function") return run();
    const p = CF.press(b, null, run);
    if (p === null) busy.delete(k);
    return p;
  }

  // 1.5.161: each draft's card, drawn again only when what it shows changes (its draft, the models, the blocks, and for
  // a Run again draft its column's pictures). Any layout draws the list with these two.
  const drawn = new Map(); // draft id -> { sig, node }
  function sigOf(d, s) {
    const cols = (s && s.columns) || [];
    const c = d.column ? cols.find(x => x.column === d.column) || null : null;
    const colBlock = d.column ? (d.asset || "") + "@" + (d.style || "") : "";
    const lt = c ? [...(c.history || [])].reverse().find(r => r.picture) || null : null;
    // 1.5.185: what the card shows of its draft, so the reading's record of a draft Work on this drew is not drawn again
    const shown = [d.draft, d.asset, d.style, d.model, d.reviewer_model, d.effort, d.max_rounds, d.goal, d.confirmed, d.words, d.column, d.note, !!d.pending];
    return JSON.stringify([shown, (s && s.draft_models) || null, (s && s.block_ids) || null, Object.keys((s && s.blocks) || {}), cols.map(x => x.block),
      c ? [c.target && c.target.reference, lt && lt.picture] : null, d.column ? ((s && s.pictures) || {})[colBlock] || null : null, typeof CF.pics === "function"]);
  }
  CF.draftNodes = function (ds, s) {
    const keep = new Set();
    const nodes = (ds || []).map(d => {
      keep.add(d.draft);
      let sig;
      try { sig = sigOf(d, s); } catch (e) { sig = String(Math.random()); }
      const had = drawn.get(d.draft);
      if (had && had.sig === sig) return had.node;
      let node;
      try { node = CF.draftCard(d, s); } catch (e) { node = el("div", { class: "notice", "data-cf-draft-id": d.draft, text: "This draft could not be drawn" }); }
      drawn.set(d.draft, { sig, node });
      return node;
    });
    for (const k of [...drawn.keys()]) if (!keep.has(k)) drawn.delete(k);
    return nodes;
  };
  // Puts the cards in `box`, touching nothing when they are the same ones; a field he was in keeps the focus.
  CF.placeDrafts = function (box, nodes) {
    const now = box.children;
    if (now.length === nodes.length && nodes.every((n, i) => now[i] === n)) return false;
    const doc = box.ownerDocument || document, a = doc && doc.activeElement;
    const card = a && a !== doc.body && typeof box.contains === "function" && box.contains(a) && a.closest ? a.closest("[data-cf-draft-id]") : null;
    const was = card ? [card.getAttribute("data-cf-draft-id"), a.getAttribute("data-cf-draft-field"), a.getAttribute("data-cf-draft")] : null;
    box.replaceChildren(...nodes);
    if (was && !box.contains(a)) {
      const n = nodes.find(x => x.getAttribute && x.getAttribute("data-cf-draft-id") === was[0]);
      const f = n && (was[1] ? n.querySelector('[data-cf-draft-field="' + was[1] + '"]') : was[2] ? n.querySelector('[data-cf-draft="' + was[2] + '"]') : null);
      if (f && typeof f.focus === "function") f.focus();
    }
    return true;
  };
  function picked(input) {
    const card = input.closest("[data-cf-draft-id]"), id = card && card.getAttribute("data-cf-draft-id");
    if (!id || /^pending-/.test(id)) return; // 1.5.185: a card still on its way has no draft to set yet
    const k = input.getAttribute("data-cf-draft-field"), v = String(input.value).trim();
    let value;
    if (k === "max_rounds") {
      value = Number(v);
      if (!Number.isInteger(value) || value < 1 || value > 100) { CF.say("Max rounds is a whole number from 1 to 100"); return; }
    } else if (k === "goal") {
      value = v === "" ? null : Number(v);
      if (value !== null && !(value >= 10 && value <= 100)) { CF.say("The goal is a total from 10 to 100, or left empty for none"); return; }
    } else if (k === "note") {
      // his own words as typed (Evani.App keeps them tidy); '' takes the note off
      value = String(input.value);
      if (value.trim().length > NOTE_MAX) { CF.say("Your note is up to " + NOTE_MAX + " characters"); return; }
      if (value.trim() === String((((CF.state && CF.state.drafts) || []).find(x => x.draft === id) || {}).note || "").trim()) return;
    } else value = v === "" ? null : v;
    if (k === "effort" && value === null) return;
    return send({ type: "draft.set", draft: id, [k]: value });
  }

  // 1.5.185: only the drafts, drawn again now (Work on this's card), without painting the whole board; a layout that
  // draws the list itself (CF.draftsMounted = false, view/board.js) puts its own here.
  CF.paintDrafts = function () {
    if (CF.draftsMounted === false || !CF.shell || !CF.shell.drafts || !CF.state) return;
    const nodes = CF.draftNodes(CF.draftList(CF.state), CF.state);
    CF.placeDrafts(CF.shell.drafts, nodes);
    CF.shell.drafts.hidden = nodes.length === 0;
    if (nodes.length) CF.shell.empty.hidden = true;
    if (typeof CF.pressMark === "function") CF.pressMark();
  };
  CF.parts.push({
    mount(sh) {
      drawn.clear();
      sh.drafts = el("div", { class: "cols cf-drafts", "data-cf": "drafts", "aria-label": "Draft columns", hidden: true });
      sh.cols.parentNode.insertBefore(sh.drafts, sh.cols);
      sh.root.addEventListener("change", e => {
        const t = e.target && e.target.closest ? e.target.closest("[data-cf-draft-field]") : null;
        return t ? picked(t) : undefined;
      });
      sh.root.addEventListener("click", e => {
        const b = e.target && e.target.closest ? e.target.closest("[data-cf-draft]") : null;
        if (!b || b.disabled) return;
        const card = b.closest("[data-cf-draft-id]"), id = card && card.getAttribute("data-cf-draft-id");
        if (!id || /^pending-/.test(id)) return;
        const what = b.getAttribute("data-cf-draft");
        if (typeof CF.pressing === "function" && CF.pressing(CF.pressKeyOf(b))) return;
        if (what === "confirm") return button(id, { type: "draft.confirm", draft: id }, b);
        if (what === "go") return button(id, { type: "draft.go", draft: id }, b);
        if (what === "discard") return button(id, { type: "draft.discard", draft: id }, b);
      });
    },
    paint(s) {
      const sh = CF.shell, ds = CF.draftList(s);
      if (CF.draftsMounted === false) { sh.drafts.hidden = true; return; }
      const nodes = CF.draftNodes(ds, s);
      CF.placeDrafts(sh.drafts, nodes);
      sh.drafts.hidden = nodes.length === 0;
      if (nodes.length) sh.empty.hidden = true;
    }
  });
})();
