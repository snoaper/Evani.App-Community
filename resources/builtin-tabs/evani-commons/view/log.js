/* Evani.commons 1.5.128 (the clean rebuild's step T-1): the log, drawn from state().log.
   Every line is one event of the ledger, newest first: when, which column, and the event's own `words` (the plain
   sentence the code that made it wrote). Nothing is reworded, joined or left out here. */
(function () {
  "use strict";
  const CF = window.CF, el = CF.el;
  let list = null, count = null, last = "";
  CF.parts.push({
    mount(sh) {
      count = el("small", { "data-cf": "logcount" });
      list = el("ol", { class: "cf-log", "data-cf": "log", "aria-label": "What happened, newest first" });
      // 1.5.151: the Log is its own box in the side, after the Done log (view/cards.js) when that is there.
      const had = sh.side.querySelector("[data-cf=\"logbox\"]");
      if (had) had.remove();
      sh.side.append(el("section", { class: "cf-logbox", "data-cf": "logbox", "aria-label": "Log" }, el("h2", {}, el("span", { class: "wsh2t", text: "Log" }), count), list));
      last = "";
    },
    paint(s) {
      const log = s.log || [];
      const sig = log.length + ":" + (log.length ? log[log.length - 1].seq : 0);
      if (sig === last) return;
      last = sig;
      count.textContent = log.length === 0 ? "nothing yet" : log.length + (log.length === 1 ? " line" : " lines");
      const rows = [];
      for (let i = log.length - 1; i >= 0; i--) {
        const e = log[i];
        rows.push(el("li", { "data-cf-log": e.seq, class: "cf-l" + (e.type === "blocked" || e.type === "step.failed" ? " bad" : e.type === "hold.on" || e.type === "stop.on" ? " warn" : "") },
          el("time", { datetime: e.at, text: CF.when(e.at) }),
          e.column ? el("span", { class: "cf-lc", text: "Column " + CF.columnNo(e.column) }) : el("span", { class: "cf-lc all", text: "Everything" }),
          el("span", { class: "cf-lw", "data-cf-words": true, text: e.words })));
      }
      list.replaceChildren(...rows);
    }
  });
})();
