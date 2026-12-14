/* Evani.commons 1.5.215: "Send all fly-around pages" (docs/commons-fly-from-round.md "Send all fly-around pages").
   The orchestrator's brief of 10 Dec 2026, for the owner: each scene's fly-around page comes back only on his "Send its
   fly-around page" on that item, and clicking 27 times is poor, so one button in the Workshop's run settings sends them all.
   This file only draws (Evani.App's own words, state().fly_all):
     - the button "Send all fly-around pages (N)", where N is how many Evani.App would send now; drawn only when there is one
       to send and no run is at work. Its click is view/commands.js's: the first click only asks ("Send all N pages?"), the
       second sends ONE evani.commons.cmd({ type: "fly.page.all" }), which Evani.App takes only from his own click here;
     - while it runs: one line under the header, "Sending fly-around pages: 3 of 27 done, building <item> now", with Stop
       ({ type: "fly.page.all.stop" }: the page being built finishes, nothing more starts);
     - once it ends: the summary, sent, not sent (each with Evani.App's reason) and skipped, until he hides it.
   Nothing here sends, keeps or reads anything else. */
(function () {
  "use strict";
  const CF = window.CF, el = CF.el;
  let hidden = ""; // the run whose summary he hid (this page only)
  const nameOf = b => { const x = typeof CF.block === "function" ? CF.block(b) : null; return x ? x.name + (x.styleName ? " · " + x.styleName : "") : String(b); };
  const plural = (n, one, many) => n + " " + (n === 1 ? one : (many || one + "s"));
  // The button's tooltip: what it does, then the items it would send, by name (at most 40 named).
  function titleOf(offer) {
    const blocks = offer && Array.isArray(offer.blocks) ? offer.blocks : [];
    const names = blocks.slice(0, 40).map(nameOf).join(", ") + (blocks.length > 40 ? ", and " + (blocks.length - 40) + " more" : "");
    return String((offer && offer.words) || "") + (names ? ". It would send: " + names + "." : "");
  }
  CF.flyAllButton = function (offer) {
    const n = offer && Number(offer.count) > 0 ? Number(offer.count) : 0;
    const label = "Send all fly-around pages (" + n + ")";
    return el("button", { type: "button", "data-cf-cmd": "fly.page.all", "data-cf-label": label, "data-cf-count": String(n), class: "cf-flyall-btn", title: titleOf(offer), text: label });
  };
  function list(results, outcome, title) {
    const rows = results.filter(r => r.outcome === outcome);
    if (!rows.length) return null;
    return el("details", { class: "cf-flyall-list", "data-cf-flyall-list": outcome },
      el("summary", { text: title + " (" + rows.length + ")" }),
      el("ul", {}, ...rows.map(r => el("li", {}, el("b", { text: nameOf(r.block) }), outcome === "sent" ? null : el("span", { text: ": " + String(r.words || "") })))));
  }
  function panelOf(run) {
    const c = run.counts || { sent: 0, refused: 0, skipped: 0 };
    if (run.running) {
      const stop = el("button", { type: "button", "data-cf-cmd": "fly.page.all.stop", disabled: !!run.stopping, title: "The page being built now finishes; nothing more starts. Nothing already sent is taken back.", text: run.stopping ? "Stopping…" : "Stop" });
      const at = Math.min(run.total, run.done + (run.current ? 1 : 0));
      return [
        el("span", { class: "cf-flyall-head", role: "status" },
          el("b", { text: "Sending " + at + " of " + run.total + "…" + (run.stopping ? " (stopping after this one)" : "") }),
          run.current ? el("span", { class: "cf-flyall-now", title: nameOf(run.current), text: "Building " + nameOf(run.current) + " now" }) : null),
        el("progress", { class: "cf-flyall-bar", max: String(Math.max(1, run.total)), value: String(run.done), "aria-label": run.done + " of " + run.total + " fly-around pages done" }),
        el("span", { class: "cf-flyall-tally", text: plural(c.sent, "sent", "sent") + " · " + c.refused + " not sent · " + c.skipped + " skipped" }),
        stop];
    }
    const waits = c.sent > 0
      ? (c.sent === 1 ? "It waits" : "All " + c.sent + " wait") + " for your Approve on Evani.App, under “Scene pages waiting for you”. Nothing is public before."
      : "Nothing new waits for your Approve.";
    const paused = run.paused_until ? " Evani.app said not now, so the rest were not tried: press Send all again later (pages sent already are skipped)." : "";
    return [
      el("span", { class: "cf-flyall-head", role: "status" },
        el("b", { text: "Fly-around pages: " + plural(c.sent, "page") + " sent, " + c.refused + " not sent, " + c.skipped + " skipped." }),
        el("span", { class: "cf-flyall-done", text: waits + paused })),
      el("button", { type: "button", "data-cf-flyall-hide": run.id, title: "Hides this summary here. Nothing is changed or sent.", text: "Hide" }),
      el("div", { class: "cf-flyall-lists" }, list(run.results || [], "sent", "Sent"), list(run.results || [], "refused", "Not sent"), list(run.results || [], "skipped", "Skipped"))];
  }
  CF.parts.push({
    mount(sh) {
      sh.flyAllSlot = el("span", { "data-cf": "flyallbtn", class: "cf-flyall-slot" });
      sh.tools.append(sh.flyAllSlot);
      sh.flyAll = el("div", { class: "cf-flyall", "data-cf": "flyall", hidden: true });
      sh.hold.after(sh.flyAll);
      sh.flyAll.addEventListener("click", e => {
        const h = e.target.closest("[data-cf-flyall-hide]");
        if (!h) return;
        hidden = h.getAttribute("data-cf-flyall-hide") || "";
        sh.flyAll.hidden = true;
        sh.flyAll.replaceChildren();
      });
    },
    paint(s) {
      const sh = CF.shell, f = s && s.fly_all;
      const run = f && f.run ? f.run : null;
      // The button: only with something to send and no run at work. A button that is asking ("Send all N pages?") or
      // pressed stays as it is while the count is the same.
      const n = f && f.offer ? Number(f.offer.count) || 0 : 0;
      const want = n > 0 && !(run && run.running);
      const have = sh.flyAllSlot.firstChild;
      if (!want) { if (have && !have.hasAttribute("data-cf-press")) sh.flyAllSlot.replaceChildren(); }
      else if (!have || have.getAttribute("data-cf-count") !== String(n)) sh.flyAllSlot.replaceChildren(CF.flyAllButton(f.offer));
      else have.title = String(f.offer.words || "");
      // The run's line, or its summary until he hides it.
      if (!run || (!run.running && run.id === hidden)) { sh.flyAll.hidden = true; sh.flyAll.replaceChildren(); return; }
      sh.flyAll.hidden = false;
      sh.flyAll.classList.toggle("cf-flyall-on", !!run.running);
      const open = new Set(Array.from(sh.flyAll.querySelectorAll("details[open]")).map(d => d.getAttribute("data-cf-flyall-list")));
      sh.flyAll.replaceChildren(...panelOf(run).filter(Boolean));
      for (const d of sh.flyAll.querySelectorAll("details")) if (open.has(d.getAttribute("data-cf-flyall-list"))) d.open = true;
      if (typeof CF.pressMark === "function") CF.pressMark();
    }
  });
})();
