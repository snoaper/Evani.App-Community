/* Evani.commons 1.5.128 (the clean rebuild's step T-1): the loader of the new view.
   It asks Evani.App once which flow runs (evani.commons.state(), step A-12) and keeps the answer in window.CF_FLOW,
   a promise of "old" or "new".
   - "old" (every PC until the owner switches): it adds nothing and hides nothing; the page is the one it always was.
   - "new": it adds the view's style sheet and files (FILES below), hides the old page's parts
     and starts the view in its own root. The old page's start (as4.js boot) waits for the same answer and does not
     start beside the new flow, so the two never run together.
   This file starts no work and keeps no state.
   1.5.140: view/mine.js (My items: "+ Add your own item" again) and view/scenes.js (scenes of your own) join the list.
   1.5.144: view/pics.js (every item's Reference and Latest pictures, Bible REPO-44), straight after the state, so every
   view after it can draw the pair.
   1.5.154 (the Workshop redesign, the owner's mock-up of 2026-11-25): view/attention.js (what each column needs) after the
   state, and view/board.js (the sorted Workshop: strip, filters, Working Now, Queue, Attention, Activity) last, so it
   lays out what the other parts drew.
   1.5.148 (the owner's screenshot on 1.5.146, 2026-11-25: the Workshop showed the OLD board's cards, "Fable 5.2 xhigh
   stopped", "Press Go again to retry", with commons.flow "new"): before, no answer within 4 seconds, a refusal or a read
   that threw all counted as "old", and the full state() it asked for opens the ledger and asks the website for its
   trusted list, so a slow answer brought the whole old board back, with its Go buttons. Now:
   - it asks only which flow runs (state({ flow_only: true }), which Evani.App answers from its setting alone, at once);
   - the page is "old" only when Evani.App says "old", or has no new-flow bridge at all (an Evani.App before 1.5.127);
   - no answer, a refusal or a failed read is never "old": the old page stays hidden, one plain line says it is waiting,
     and it asks again (after 2, 4, 8, then every 15 seconds). A late answer still counts.
   1.5.153: view/drafts.js (the draft column cards: Add column's empty card, picked and confirmed on the card).
   1.5.215: view/flyall.js (Send all fly-around pages: its button in the run settings, its progress and summary) straight
   after view/commands.js, whose tool row it adds to.
   1.5.214: view/startagain.js (Start again… and Put back on the Tree's right-click menu) straight after view/tree.js, whose
   menu it adds to.
   1.5.203: view.css and board.css load together before the view starts (no unstyled first frames; below). */
(function () {
  "use strict";
  const FILES = ["view/state.js", "view/attention.js", "view/pics.js", "view/cards.js", "view/drafts.js", "view/log.js", "view/commands.js", "view/flyall.js", "view/mine.js", "view/scenes.js", "view/tree.js", "view/startagain.js", "view/board.js"];
  const QUIET = 4000; // an ask with no answer by then: the waiting line, and another ask
  const AGAIN = [2000, 4000, 8000, 15000];
  const doc = document;
  let unhide = () => {};
  const ask = () => new Promise(done => {
    const c = window.evani && window.evani.commons;
    if (!c || typeof c.state !== "function") return done("old"); // an Evani.App with no new flow at all
    // While Evani.App has not said, the old page is hidden: it never shows, even for a moment, beside the new flow.
    const css = doc.createElement("style"); css.id = "cfAskCss";
    css.textContent = "html.cf-asking body>:not(#cfWait):not(#cfRoot):not(script):not(link):not(style){display:none!important}#cfWait{margin:24px;font:14px/1.5 system-ui,sans-serif;opacity:.8}";
    doc.head.appendChild(css);
    doc.documentElement.classList.add("cf-asking");
    unhide = () => { doc.documentElement.classList.remove("cf-asking"); css.remove(); };
    let said = false, tries = 0, wait = null;
    const say = flow => {
      if (said) return; said = true;
      if (wait) wait.remove();
      // "new": the old page stays hidden until the view's own hiding (cf-new) is on, so it never shows in between.
      if (flow === "old") unhide();
      done(flow);
    };
    const waiting = why => {
      if (said) return;
      if (!wait) { wait = doc.createElement("div"); wait.id = "cfWait"; wait.setAttribute("role", "status"); doc.body.appendChild(wait); }
      wait.textContent = "Evani.commons is waiting for Evani.App to say which board runs here (" + why + "). It asks again by itself; nothing runs meanwhile.";
    };
    const once = () => {
      if (said) return;
      const n = ++tries;
      let answered = false;
      const next = why => { if (said) return; waiting(why); setTimeout(once, AGAIN[Math.min(n - 1, AGAIN.length - 1)]); };
      setTimeout(() => { if (!answered && !said && n === tries) next("no answer yet"); }, QUIET);
      let p;
      try { p = Promise.resolve(c.state({ flow_only: true })); } catch (e) { p = Promise.reject(e); }
      p.then(s => {
        answered = true;
        if (s && s.ok === true && (s.flow === "new" || s.flow === "old")) return say(s.flow);
        if (n === tries) next((s && s.words) ? String(s.words).slice(0, 160) : "it did not say");
      }, e => {
        answered = true;
        if (n === tries) next("it did not answer: " + String((e && e.message) || e).slice(0, 120));
      });
    };
    once();
  });
  window.CF_FLOW = ask();
  window.CF_FLOW.then(async flow => {
    if (flow !== "new") return;
    let env = {};
    try { env = (await window.evani.env()) || {}; } catch (e) { env = {}; }
    if (env.mode === "action") return unhide(); // the hidden copy that answers agents' calls has no screen to draw on
    doc.documentElement.classList.add("cf-new");
    if (env.theme === "light") doc.documentElement.classList.add("light");
    // 1.5.203 (the owner, 7 Dec 2026: "when the Evani comments loads up, it first looks like this, before it goes into
    // its final view. And this doesn't look professional"): both of the view's style sheets, view.css and the Workshop's
    // board.css, are asked for here, at once, side by side with the files, and the view starts only when both are in
    // (or could not load). Before, board.css was added by view/board.js as it drew the board, so the board's first frames
    // (its strip, toolbar and groups, "Done" twice) showed with no styles until it arrived; and the view could draw
    // before view.css was in. board.js still adds board.css itself where this loader is older (data-cfb-css).
    const sheet = (href, mark) => new Promise(done => {
      const l = doc.createElement("link"); l.rel = "stylesheet"; l.href = href;
      if (mark) l.setAttribute(mark, "");
      l.onload = () => done(true); l.onerror = () => done(false);
      doc.head.appendChild(l);
    });
    const viewCss = sheet("view/view.css"), sheets = Promise.all([viewCss, sheet("view/board.css", "data-cfb-css")]);
    // The asking style goes once the view's own style sheets are in: view.css hides the old page (if it could not load,
    // the asking style keeps it hidden, never the old board).
    sheets.then(() => viewCss).then(ok => { if (ok) unhide(); });
    const root = doc.createElement("div"); root.id = "cfRoot"; root.className = "cf";
    doc.body.appendChild(root);
    // One file after another, in order; the view starts when the last one is in and its style sheets are. A file that
    // is not in this bundle yet is skipped (its part of the view is simply not drawn).
    const next = i => {
      if (i >= FILES.length) { sheets.then(() => { if (window.CF && typeof window.CF.start === "function") window.CF.start(root); }); return; }
      const s = doc.createElement("script"); s.src = FILES[i]; s.async = false;
      s.onload = () => next(i + 1); s.onerror = () => next(i + 1);
      doc.body.appendChild(s);
    };
    next(0);
  });
})();
