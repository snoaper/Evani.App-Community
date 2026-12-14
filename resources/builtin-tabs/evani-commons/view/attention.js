/* Evani.commons 1.5.154 (1.5.156): what each column needs (the Workshop redesign, the owner's mock-up of 2026-11-25, confirmed
   "Yes, with all four changes").
   Root cause of the old Workshop (5 Whys): every column was the same big card in one sideways row, so what was handed
   in, what was working, what waited and what needed him all looked alike; a block said only the engine's raw sentence.
   This file is the one place that sorts a column, as plain look-ups in its own record (never a clock, never a guess):
   - CF.statusOf(c): "working" | "queued" | "waiting" | "blocked" | "done"
       done     the column's run is finished (view/cards.js CF.finishedOf when it is there, else step "done" with no stop
                or block): it leaves the Workshop for Completed;
       blocked  the machine blocked it (c.blocked), or it waits for the blocks it is built from (wait "blocks");
       queued   it waits for a place or for helpers (wait "queue" / "busy"), or was added and never started;
       waiting  stopped, held by Hold all, or waiting on usage, Evani.app, the network or a claim elsewhere;
       working  a step is under way.
   - CF.attentionOf(c): for a blocked one, whether it needs the owner or clears by itself, its whole reason (never cut),
     what happens next, and the action Resolve runs for that kind of block:
       retry  the step that failed is tried once more (the existing { type: "retry" }; the machine accepts it only
              for a blocked column in a work step);
       go     a run that ended blocked starts again (the existing { type: "go" }, with the header's Max rounds and Goal);
       open   Retry would only hit the same refusal: Resolve opens the column (its History and Details) so he decides;
       remove the column is a duplicate of an item under its block's main id (alias-id, 1.5.156): nothing it makes can
              ever be sent, so "Remove this duplicate column" (the existing { type: "column.remove" }, asked once more
              on the button, its rounds kept) is offered instead of a retry; it stays the owner's click;
       check  it clears by itself: "Check again now" reads the state again; nothing is sent.
     1.5.156 (Evani.Dev column 112, 2026-11-26: Resolve on an alias-id block retried the send, which was refused again
     the same way). 5 Whys: the machine blocks a work step only on a refusal the engine calls final (the same request can
     never succeed, commonsMachine.ts onFailed), after MAX_TRIES failed tries ("tries") or when a step never finished
     ("idle"); this file's hand-written list of refusals a retry can't clear lacked alias-id and the hand-in's other
     final ones, so they fell through to a retry. Now only RETRY_CODES get a retry; every other block in a work step opens
     the column with its plain reason, and a block's Go is offered only when its run has ended.
     The machine never lifts a block by itself (src/shared/commonsMachine.ts block()): only the owner's Retry or Go does.
     So every c.blocked "needs you"; only a wait clears by itself.
   - CF.reviewedNow(c): is the column's current round reviewed, and not being built? (Kept for the card's
     data-cfb-reviewed mark; since 1.5.160 Submit is no longer on the cards at all.)
   - CF.rescueOf(c) (1.5.160): whether Submit is offered, and why. The owner, 2026-11-26, relayed from Evani.Dev: "I do not
     understand why we have submit buttons all submissions are automated", and his answer: "Show Submit only when an
     automatic submit failed". Every run sends by itself: a round a trusted reviewer scores as better than what is live
     is folded, packed and sent with no click (src/shared/commonsMachine.ts onReview, advance), and the heartbeat sends a
     missed hand-in (src/main/commons/sync.ts). So Submit is a rescue, offered only where that could not happen
     (.evani/tmp/commons-submit-audit/FINDING.md):
       blocked  the column is blocked and Evani.App says Submit can still do something for its round (not a duplicate:
                alias-id offers Remove only);
       unsent   its run has ended and Evani.App says its round can still be sent (a missed hand-in, a score no longer
                trusted for the lock, a picture to re-shoot, a refusal to pack again, an old round to keep): the
                automatic send didn't happen, so it is "Ready to submit" in the Blocked section, never left resting.
     Never while it is at work, waiting, held by Hold all or stopped: those send by themselves once they go on (Go lifts
     a stop; Lift ends Hold all).
   - 1.5.172 (the owner, 2026-11-27: "if something is rejected it's fine thta we have the ability to rerun, but also be
     good to allow it to be dismissed"): a Rejected item has Dismiss beside Run again (`dismiss`). His click records that
     he has seen it (rejection.dismiss: one line in the column's history); the column then rests with the finished ones
     (view/cards.js CF.dismissedOf), its round and threads kept, Run again still there. Only Rejected items get it: every
     other Blocked item still needs something done, or clears by itself.
   - 1.5.204 (7 Dec 2026, the owner's confirmed brief "Auto root-cause repair for failed builds": "if it fails, then fix the
     reason it fails. Like, actually fix that. Fix the root-cause. Go just try again. You'll get the same response."):
     Evani.App's own `column.repair_view` (src/shared/commonsRootRepair.ts repairViewOf) says whether a repair helper is at
     work on the block (then it clears by itself: "Repairing", never "Needs you"), what the last repair found (CF.repairLine,
     on the card beside its final result), and whether Resolve starts a repair (`resolve_repairs`: a failure that would come
     back the same way). Then Resolve is "Repair and retry" (the same { type: "retry" }: the machine starts the repair, and
     the step runs again by itself after it); a passing glitch keeps the plain retry.
   - 1.5.213 (the owner's card answer "Yes, go ahead" to "Go ahead with 'Close the hidden-file gap in commons package checks'?",
     held because "plainer block reasons … changes how every reason looks"): a block's red line was the engine's raw sentence
     ("crates/evani-grass/Cargo.toml … ((workspace))"). CF.blockHeadline(c) now says it as one short plain headline (what is
     wrong, and what happens next), by the block's code and step; a code it doesn't know gets the step's generic headline,
     never the raw text. The raw words stay whole under it as the card's quiet details (`detail`, CF.reasonDetail).
     Why a block is a block is unchanged: only how its reason reads.
   Nothing here sends, keeps or reads anything. */
(function () {
  "use strict";
  const CF = window.CF;
  if (!CF) return;
  const WORK = ["check_online", "build", "review", "fold", "pack", "send"];
  const BUILDING = ["check_online", "build"];
  CF.WORK_STEPS = WORK;

  const rejected = c => typeof CF.rejectedOf === "function" && !!CF.rejectedOf(c);
  const notReceived = c => { const h = typeof CF.handinOf === "function" ? CF.handinOf(c) : null; return !!h && h.state === "not-received"; };
  const finished = c => {
    if (typeof CF.finishedOf === "function") { try { return !!CF.finishedOf(c); } catch (e) { /* fall back below */ } }
    return c.step === "done" && !c.blocked && !c.stop;
  };
  CF.statusOf = function (c) {
    if (!c) return "waiting";
    if (c.blocked) return "blocked";
    if (finished(c)) return "done";
    if (c.wait && c.wait.reason === "blocks" && !c.stop) return "blocked";
    if (c.stop) return "waiting";
    if (c.wait) return c.wait.reason === "queue" || c.wait.reason === "busy" ? "queued" : "waiting";
    if (WORK.indexOf(c.step) >= 0) return "working";
    // 1.5.166: a round Evani.app has no hand-in of is not waiting for anyone: Blocked, with Run again (CF.attentionOf).
    // (A round the owner rejected is never Blocked since 2 Dec 2026: it is one "Rejected" line in the Done log for a day,
    // view/cards.js CF.finishedOf, so it is "done" above.)
    if (notReceived(c)) return "blocked";
    // 1.5.160: a run that ended with a round Evani.App can still send: its automatic send didn't happen, so it is a
    // rescue in the Blocked section ("Ready to submit"), never left resting in Queue / Waiting.
    if (typeof CF.rescueOf === "function" && CF.rescueOf(c)) return "blocked";
    // added, never started (or a run that ended without finishing): it waits for a Go
    return c.n > 0 || c.step === "done" ? "waiting" : "queued";
  };
  CF.STATUS_WORDS = { working: "Working", queued: "Queued", waiting: "Waiting", blocked: "Blocked", done: "Completed" };

  // ---- the blocks that Retry cannot clear: the same refusal would come back ----
  const OPEN_CODES = {
    "same-reshoot": "Its author sent the same picture again, so another try gives the same result.",
    "reshoot-failed": "The picture could not be shot again.",
    "adopt-failed": "The old board's round could not be kept as it was.",
    "merge-conflict": "Its change clashes with this project’s main code.",
    "import-conflict": "Its change clashes with what is already in this project.",
    "already-live": "Evani.app already has this version.",
    "no-png-original": "Its first reference is not a PNG picture.",
    "not-a-picture": "Its reference is not a picture.",
    "too-big": "It is over the size limit.",
    "code-item": "It is a code item, checked in this project only.",
    "no-mechanic": "This project's catalogue doesn't list that mechanic.",
    "bad-arguments": "It was asked for something it can't do.",
    "no-block": "Its block is not in this project's list.",
    "no-tree": "Its building-block tree can't be read.",
    "no-proof": "Evani.App has no proof of the step it needs.",
    "site-refused": "Evani.app turned the round down.",
    "shared-file": "Evani.app's version and this PC's both change the same file.",
    "over-local-refused": "Evani.app's version can't replace this PC's copy.",
    "over-local-missing": "Evani.app's version is missing pieces this PC's copy needs.",
    "local-uncommitted": "This PC's copy has changes that aren't saved in the project yet.",
    // Evani.App's package code check before a live version is folded in (docs/evani-commons.md 2.5, 10 Dec 2026)
    "not-a-package": "Its code doesn't pass Evani.commons's checks, so it isn't built on this PC.",
    // the hand-in's own final refusals (src/main/commons/handin.ts, refused(…, true)) and Evani.app's (SITE_FINAL)
    "bad-round": "Its round can't be found any more.",
    "not-handed-in": "Its round isn't trusted and better than what it started from, so it isn't sent to Evani.app.",
    "no-commit": "Its round isn't in this project’s main code.",
    "no-reference": "It has no reference picture to send with it.",
    "code-changed": "Its round was changed after it was built and scored.",
    "bad-package": "Its package is one Evani.app would refuse; Submit makes it again.",
    "package-gone": "Its package is no longer on this PC, and making it again would give a different version.",
    "site-one-handin": "Evani.app still answers this round with its first hand-in, until the website is updated.",
    "bad-receipt": "Evani.app turned down the round's receipt.",
    "not-certified": "Evani.app doesn't count the round as certified.",
    "not-better": "Evani.app says the round doesn't beat what is already there.",
    "wrong-area": "Evani.app says it was sent to the wrong area.",
    "other-spelling": "Evani.app has this item under another spelling.",
    "already-checked": "Evani.app has checked this round already.",
    "too-large": "Evani.app says it is too large.",
    "not-found": "Evani.app can't find the item it is for.",
    // the owner's re-make of a live version (src/main/commons/handin.ts, 29 Nov 2026): refused for good as it stands
    "rebase-no-fold": "A re-made copy of the live version is not built on here; it goes live only when you approve it on Evani.app.",
    "rebase-owner-send": "Only your own click on Send sends a re-made copy of the live version.",
    "rebase-not-same": "The re-made copy does not look exactly like the live version, so nothing is kept or sent."
  };
  // The only blocks a retry can clear: a step that failed MAX_TRIES times for a reason that may pass ("tries"), and one
  // that never finished ("idle"). Every other block of a work step came from a refusal the engine called final.
  const RETRY_CODES = { tries: true, idle: true };
  CF.RETRY_CODES = Object.keys(RETRY_CODES);
  CF.OPEN_CODES = Object.keys(OPEN_CODES);
  const ALIAS = "alias-id";
  // The block an alias-id refusal names as its own ("<old id> is another id of <main id>, so …", handin.ts send()), in
  // plain words, and whether Evani.app has it live (the state's blocks, as the Library shows them).
  CF.duplicateOf = function (c) {
    const words = String((c && c.blocked && (c.blocked.raw || c.blocked.words)) || "");
    const m = /is another id of (\S+?)(?:,|\s|$)/.exec(words);
    const key = m ? m[1] : "";
    const blocks = (CF.state && CF.state.blocks) || {};
    const b = key && typeof CF.block === "function" ? CF.block(key) : null;
    const name = b ? b.name + (b.styleName ? " (" + b.styleName + ")" : "") : "";
    return { key, name, live: !!(key && blocks[key] && blocks[key].live) };
  };
  // 1.5.179 (the owner, relayed 28 Nov 2026, of column 147's Blocked card, "Open to decide" and "Submit": "this should also
  // allow me to say like run again and first modify"): a block Evani.App was told can never pass as it is (a final
  // refusal, OPEN_CODES or a work step's non-retry code). Nothing on its card may offer to try it as it is again.
  // 2 Dec 2026 (Evani.Dev columns 165, 168, 195, 196, 198): an online check blocked for want of a reference picture and
  // prompt is cleared by a retry, which has Evani.App make them (makeReference.ts) and start: never a "can never pass".
  const makesOwn = c => !!c && !!c.blocked && String(c.blocked.code || "") === "no-reference" && String(c.step || "") === "check_online";
  CF.makesOwnReference = makesOwn;
  // 1.5.195 (3 Dec 2026, Evani.Dev column 206, Bark, oak: "The test package refused the build (error): The engine's command
  // gave no answer (exit 101): Access is denied. (os error 5)"): the engine's command never ran (cargo could not rebuild its
  // tool while another command of the same checkout used it; Windows could not start it). That is the computer, not the
  // request (engine.ts startFailure), and since that fix such a start waits and is tried again by itself. A block written
  // before it still carries a final mark, so its card reads it by its words: Resolve tries it again, never "can never pass".
  const ENGINE_START = /\bexit (?:101|3221225794|-1073741502)\b[\s\S]*?(?:access is denied|os error 5\b|used by another process|os error 32\b)|\bexit (?:3221225794|-1073741502)\b|could not be rebuilt while another command|could not start the engine[’']s command|engine[’']s launcher was busy/i;
  const engineStart = c => !!c && !!c.blocked && ENGINE_START.test(String(c.blocked.raw || c.blocked.words || ""));
  CF.engineStartBlock = engineStart;
  const finalBlock = c => { if (!c || !c.blocked || makesOwn(c) || engineStart(c)) return false; const code = String(c.blocked.code || ""); return code !== ALIAS && (!!OPEN_CODES[code] || (WORK.indexOf(String(c.step || "")) >= 0 && !RETRY_CODES[code])); };
  CF.finalBlock = finalBlock;
  // The column's newest round is the one the owner turned down on Evani.app (dismissed or not, at work or not): it is never
  // sent again as it is (his rule: rejected items "should not say submit, they should only be able to re-run").
  const turnedDown = c => { const x = c && c.rejected; return !!x && typeof x === "object" && Number(x.round) >= Number(c.n || 0); };
  CF.turnedDown = turnedDown;
  const TAKE_LIVE = { "shared-file": true, "over-local-refused": true, "over-local-missing": true, "local-uncommitted": true };
  // A reason Evani.App had to shorten (an older record cut mid-sentence, "… 2 other blocks (Hedgerows, Oceans") ends in "…",
  // never as if it were whole.
  // Cut: an opened "(" never closed, or a line at the old 300-character cut with no end of sentence.
  const whole = s => { const t = String(s || "").trim(); const cut = /\([^)]*$/.test(t) || (t.length >= 295 && !/[.!?…)"”’]$/.test(t)); return cut ? t.replace(/[\s,;:(]+$/, "") + "…" : t; };
  CF.wholeWords = whole;
  // 1.5.160: Submit is a rescue only (see the head of this file): { kind: "blocked" | "unsent", words } or null.
  CF.rescueOf = function (c) {
    if (!c || !c.submit || c.submit.can === false) return null;
    // 1.5.166: a round the owner rejected is never sent again as it is: Run again makes a new round.
    if (rejected(c) || turnedDown(c)) return null;
    // 1.5.179: Evani.app's live version can't be taken over this PC's copy: Submit's online check meets the same refusal.
    if (c.blocked && TAKE_LIVE[String(c.blocked.code || "")]) return null;
    const words = String(c.submit.words || "");
    // a duplicate's Submit would send its round under the second id, refused the same way: Remove is its one way out
    if (c.blocked) return String(c.blocked.code || "") === ALIAS ? null : { kind: "blocked", words };
    // stopped, waiting or held, or at work: it is sent by itself once it goes on
    if (c.stop || c.wait || WORK.indexOf(String(c.step || "")) >= 0) return null;
    return c.step === "done" || c.n > 0 || c.round ? { kind: "unsent", words } : null;
  };
  // The waits that clear by themselves, and when.
  const CLEARS = {
    blocks: "it starts by itself once the blocks it is built from have a version",
    usage: "it carries on by itself when the usage limit resets",
    offline: "it carries on by itself when this PC is back online",
    server: "it carries on by itself when Evani.app answers again",
    claim: "it carries on by itself when the other place working on this block lets it go",
    queue: "it starts by itself when a place frees up",
    busy: "it starts by itself when a helper is free",
    held: "it waits for Hold all to be lifted"
  };
  // ---- 1.5.213: a block's reason as one plain headline, the raw words as quiet details ----
  // What is wrong, by the block's code (OPEN_CODES above says it for the final ones). A code not here falls back to its step.
  const WHAT = {
    tries: "It failed several times in a row.",
    idle: "Its step never finished.",
    "fetch-failed": "Evani.app's live version could not be fetched.",
    fetching: "Evani.app's live version is still being fetched.",
    "signed-out": "This PC is not signed in to an Evani.app account that may do this.",
    "site-error": "Evani.app did not answer as it should.",
    "site-again": "Evani.app turned the round down, and it isn't sent again by itself.",
    "site-near-duplicate": "Evani.app says it is too close to a version it already has.",
    "not-packed": "Its round has no package ready to send yet.",
    "package-changed": "Its package changed after it was made.",
    "engine-other-version": "The engine and its package disagree about the version.",
    "other-block": "Its package is for another block.",
    "not-a-package": "Evani.app's live version can't be read as a package.",
    "turned-down-clash": "The version you turned down clashes with this project.",
    "rebase-no-live": "The live version's package isn't on this PC, so the re-made copy can't be checked.",
    "no-credentials": "Its reference picture can't go with it as a first version.",
    "scored-unproven": "Its scores can't be tied to the reference picture and prompt they were given under.",
    "reference-changed": "Evani.app's reference picture isn't the one it was scored against.",
    "prompt-changed": "Evani.app's prompt isn't the one it was scored under.",
    "not-trusted": "Its review is not from a trusted reviewer.",
    "helper-failed": "A helper stopped with an error before the step was done.",
    "seat-ended": "A helper was stopped before the step was done.",
    "blocks-mismatch": "The blocks it is built from don't match what the check expects.",
    "no-number-left": "This project has no column numbers left.",
    "block-needed": "It needs a block the catalogue doesn't have yet."
  };
  // The step that stopped, for a code with no sentence of its own.
  const STEP_THING = { check_online: "checking Evani.app", build: "building it", review: "reviewing it", fold: "adding it to this project", pack: "getting it ready to send", send: "sending it to Evani.app" };
  // What happens next, by what Resolve will do (the resolve kinds above).
  const NEXT_OF = {
    retry: "Resolve tries it again.", repair: "Resolve repairs the cause, then tries again.", go: "Resolve runs it again.",
    again: "Run again with changes to start it over.", open: "Open it to decide.", remove: "Remove it from the board.",
    submit: "Submit sends it again.", check: "It carries on by itself."
  };
  const GENERIC_NEXT = "It stays stopped until you act.";
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const sentence = s => { const t = String(s || "").trim(); return t && !/[.!?…]$/.test(t) ? t + "." : t; };
  // The headline for a column's block: what is wrong, then what happens next. Never the raw words (they are `detail`).
  // `resolve`: the action attentionOf chose (its kind and `repair` flag); without it the next step is a generic one.
  CF.blockHeadline = function (c, resolve) {
    const b = c && c.blocked;
    if (!b || typeof b !== "object") return "This column stopped and can't carry on by itself. " + GENERIC_NEXT;
    const code = String(b.code || ""), step = String(c.step || "");
    const known = has(OPEN_CODES, code) ? OPEN_CODES[code] : has(WHAT, code) ? WHAT[code] : "";
    const what = known || (has(STEP_THING, step) ? "It stopped while " + STEP_THING[step] + " and could not go on." : "This column stopped and could not go on.");
    const key = resolve && typeof resolve === "object" ? (resolve.repair ? "repair" : String(resolve.kind || "")) : "";
    return sentence(what) + " " + (has(NEXT_OF, key) ? NEXT_OF[key] : GENERIC_NEXT);
  };
  // The raw words under the headline: whole, in smaller quieter text. A short one sits in place; a long one folds under
  // "Details" (the whole of it is also the line's tooltip). Display only. Returns null when there is nothing to add.
  const LONG_DETAIL = 140;
  CF.reasonDetail = function (words, headline) {
    const t = String(words || "").trim();
    if (!t || t === String(headline || "").trim()) return null;
    const mk = (tag, cls, text) => { const e = document.createElement(tag); e.className = cls; e.textContent = text; return e; };
    if (t.length <= LONG_DETAIL) { const p = mk("p", "cf-detail", t); p.setAttribute("data-cf-detail", "short"); p.title = t; return p; }
    const d = document.createElement("details");
    d.className = "cf-detail"; d.setAttribute("data-cf-detail", "long"); d.title = t;
    d.appendChild(mk("summary", "cf-detail-s", "Details"));
    d.appendChild(mk("p", "cf-detail-t", t));
    return d;
  };
  CF.attentionOf = function (c) {
    if (!c) return null;
    const step = String(c.step || "");
    if (c.blocked) {
      const code = String(c.blocked.code || ""), why = whole(c.blocked.words || "No reason was given");
      const no = CF.columnNo ? CF.columnNo(c.column) : "";
      const work = WORK.indexOf(step) >= 0;
      if (code === ALIAS) {
        const d = CF.duplicateOf(c);
        const item = d.name || "an item under its main name";
        return { needs: true, tag: "Duplicate", code, detail: why, headline: true,
          why: "This column is a duplicate of " + item + (d.live ? ", which is already live on Evani.app." : ", the same item under its main name.") + " It was started under a second name for that item, so nothing it makes can ever be sent.",
          next: "Retry or Go would only be refused the same way. Nothing is removed until you click.",
          resolve: { kind: "remove", label: "Remove this duplicate column", does: "Takes column " + no + " off the board. Its rounds and scores stay kept under its block. It asks you once more before anything is removed." } };
      }
      // 1.5.204: a repair helper is at work on it: it clears by itself.
      const rv = c.repair_view && typeof c.repair_view === "object" ? c.repair_view : null;
      if (rv && (rv.state === "repairing" || rv.state === "waiting"))
        return { needs: false, tag: rv.state === "waiting" ? "Repair waiting" : "Repairing", code, headline: true, detail: why, why: "A repair helper is looking into what went wrong. It carries on by itself.", next: String(rv.words || "A repair helper is at work") + ".",
          resolve: { kind: "check", label: "Check again now", does: "Reads its state again now. The repair and the step after it run by themselves; nothing is sent from here." }, repair: rv, again: false };
      let resolve;
      // 1.5.204: a failure that would come back the same way: Resolve repairs its cause first, then runs the step again.
      if (rv && rv.resolve_repairs && work) resolve = { kind: "retry", label: "Repair and retry", repair: true, does: "Trying it again as it is would fail the same way. Your choices: Repair and retry starts a helper that finds the root cause, fixes it in this project (on its own branch, tested, then merged; never the live site), and then runs the step again and submits the round by itself, through the usual checks; or Run again with changes sets column " + no + " up as a draft here to pick other models, effort, rounds or goal first. Nothing starts before you press one." };
      // 1.5.179: a block that can never pass as it is: Run again with changes is its main button (the draft where he picks
      // the models, effort, rounds and goal; nothing starts before its Go), and Open shows its history. Its card says both.
      if (resolve) { /* 1.5.204: Repair and retry, above */ }
      else if (makesOwn(c)) resolve = { kind: "retry", label: "Resolve", does: "Your choices: Resolve has Evani.App make its reference picture and prompt (with ChatGPT) and then start, by itself; or Run again with changes sets column " + no + " up as a draft here to pick other models, effort, rounds or goal first. Nothing starts before you press one." };
      else if (work && engineStart(c)) resolve = { kind: "retry", label: "Resolve", does: "This stopped because the computer was busy with the engine's own tool at that moment, not because of the work; Evani.App now waits and tries again by itself when that happens. Your choices: Resolve tries the step that failed once more, as it is; or Run again with changes sets column " + no + " up as a draft here to pick other models, effort, rounds or goal first. Nothing starts before you press one." };
      else if (finalBlock(c)) resolve ={ kind: "again", label: "Run again with changes", does: "Trying it again as it is would only be refused the same way: " + (OPEN_CODES[code] || "Evani.App was told this step can never pass as it is.") + " Your choices: Run again with changes sets column " + no + " up as a draft here, where you pick its models, effort, rounds and goal, and it runs only when you press Go there; or Open to read its history first. Nothing starts before you press Go." };
      else if (work) resolve = { kind: "retry", label: "Resolve", does: "Your choices: Resolve tries the step that failed once more, as it is; or Run again with changes sets column " + no + " up as a draft here to pick other models, effort, rounds or goal first. Nothing starts before you press one." };
      else resolve = { kind: "go", label: "Resolve", does: "Your choices: Resolve runs it again with the Max rounds and Goal above; or Run again with changes sets column " + no + " up as a draft here to pick other models, effort, rounds or goal first. Nothing starts before you press one." };
      // 1.5.213: the red line is the plain headline; the engine's own words stay whole as the details under it.
      return { needs: true, tag: "Needs you", code, headline: true, why: CF.blockHeadline(c, resolve), detail: why, next: "It stays stopped until you act: Evani.App doesn't clear a block by itself.", resolve, again: resolve.kind !== "again", repair: rv };
    }
    // 1.5.166: the owner rejected its round on Evani.app: his reason, and Run again as its one action (no Submit).
    if (!c.stop && !c.wait && rejected(c)) {
      const rj = CF.rejectedOf(c);
      // Never Blocked or "needs you" since 2 Dec 2026 (statusOf: it is "done"); kept for a card that asks what it is.
      return { needs: false, tag: "Rejected", code: "rejected", why: rj.words,
        next: "The same round isn't sent again. Your choices: Run again with changes sets the column up for a new round, where you pick its models, effort, rounds and goal first; or Dismiss clears it from here. Nothing is sent until a new round passes the rules.",
        resolve: { kind: "again", label: "Run again with changes", does: "Sets the column up as a draft in the Workshop, where you pick its models, effort, rounds and goal; its Go there runs it. Nothing starts before that." },
        dismiss: { label: "Dismiss", does: "Clear this from Blocked. Nothing is deleted; you can still run it again from its column." } };
    }
    // 1.5.166: its round never reached Evani.app's approval queue (or Evani.app let it go): nothing waits for approval,
    // and resending the same round isn't offered: Run again makes a new round.
    if (!c.stop && !c.wait && WORK.indexOf(step) < 0 && notReceived(c)) {
      const h = CF.handinOf(c);
      return { needs: true, tag: "Not received", code: "not-received", why: String(h.words || "Not received by Evani.app"),
        next: "Nothing waits for approval on Evani.app for this round. Run again with changes sets the column up for a new round, where you pick its models, effort, rounds and goal first; nothing is sent until it passes the rules.",
        resolve: { kind: "again", label: "Run again with changes", does: "Sets the column up as a draft in the Workshop, where you pick its models, effort, rounds and goal; its Go there runs it. Nothing starts before that." } };
    }
    // 1.5.160: a run that ended without its round sent: Submit is the rescue, and the one button.
    const rescue = CF.rescueOf(c);
    if (rescue && rescue.kind === "unsent") {
      return { needs: true, tag: "Ready to submit", code: "unsent",
        why: "Its run has ended, and its round wasn't sent by itself.",
        next: "Nothing sends it from here but Submit: it checks the round again and sends it only if it passes the rules.",
        resolve: { kind: "submit", label: "Submit", does: rescue.words || "Checks the round again and sends it if it passes the rules." } };
    }
    // 1.5.173 (27 Nov 2026, column 145, Oceans, waited on Wave foam, whose own column was stopped): a composite whose
    // part's own column is stopped or blocked does not clear by itself. It needs that column started (view/state.js held).
    const held = c.wait && c.wait.reason === "blocks" && Array.isArray(c.wait.held) ? c.wait.held : [];
    if (held.length) {
      const names = held.map(h => h.name + " (column " + (CF.columnNo ? CF.columnNo(h.column) : h.column) + ", " + h.state + ")").join(", ");
      return { needs: true, tag: "Needs you", code: "wait:blocks-held", why: String(c.wait.words || "Waiting for the blocks it is built from"),
        next: "It can't go on until " + names + " runs again and makes a version: start that column, and this one carries on by itself.",
        resolve: { kind: "check", label: "Check again now", does: "Reads its state again now. Nothing is sent." } };
    }
    if (c.wait && c.wait.reason !== "held") {
      const r = c.wait.reason;
      return { needs: false, tag: "Will clear by itself", code: "wait:" + r, why: String(c.wait.words || "Waiting"),
        next: "No action is needed from you: " + (CLEARS[r] || "it carries on by itself") + (c.wait.until && r !== "blocks" ? " (expected " + CF.when(c.wait.until) + ")" : "") + ".",
        resolve: { kind: "check", label: "Check again now", does: "Reads its state again now. It carries on by itself either way; nothing is sent." } };
    }
    return null;
  };

  // 1.5.204: the repair's own line, beside the card's final result: "🔧 Repaired: …", "🔧 Repair failed: …", "🔧 Repairing: …".
  // Shown whole and wrapped at every width. Display only.
  CF.repairLine = function (rv) {
    if (!rv || typeof rv !== "object" || !rv.label) return null;
    const words = String(rv.words || "");
    if (rv.state === "failed" && !words) return null;
    const d = document.createElement("p");
    d.className = "cf-repair " + String(rv.state || "");
    d.setAttribute("data-cf", "repair");
    d.setAttribute("data-cf-repair", String(rv.state || ""));
    const b = document.createElement("b");
    b.textContent = "\u{1F527} " + String(rv.label);
    d.appendChild(b);
    if (words) d.appendChild(document.createTextNode(" " + words));
    return d;
  };

  // Is the current round reviewed, and nothing being built? (Submit is the main button only then.)
  CF.reviewedNow = function (c) {
    if (!c || !c.submit || c.submit.can === false) return false;
    if (BUILDING.indexOf(c.step) >= 0 && !c.stop && !c.blocked) return false;
    const h = c.history || [], r = h[h.length - 1];
    if (!r || (typeof c.n === "number" && c.n > 0 && r.n !== c.n)) return false;
    return !!(r.review || (r.legacy && r.legacy.score));
  };
})();
