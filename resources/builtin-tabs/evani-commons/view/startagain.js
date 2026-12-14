/* Evani.commons view: Start again and Put back, on the Tree's right-click menu (the owner, 10 Dec 2026, Evani.Dev's chat:
   "they need to be completely deleted so that I can start again"; Evani.App's src/main/commons/startAgain.ts,
   docs/evani-commons.md 5.84).
   - Start again… retires the item in the style the Tree shows: its rounds, its record on this PC, its stored reference
     pictures and its own files (own lock, packages). Nothing is deleted: the files go to a holding folder in the project,
     the records stay in Evani.App's log, and Put back undoes it exactly. It asks twice (the item, then "Click again"), and
     only the owner's own click counts: Evani.App refuses it from anyone else.
   - An item that still has a column is not offered it: its column is removed in the Workshop first (a column's rounds
     would otherwise be hidden under it).
   - Put back (on a retired item, while nothing of it was started again) brings back its rounds, record, reference pictures
     and files as they were. Also two clicks.
   Mechanics and My items are not offered either (their own flows). */
(function () {
  "use strict";
  const CF = window.CF;
  if (!CF || typeof xtMenuOpen !== "function" || typeof xtFind !== "function" || typeof XT !== "object") return;
  const ARM_MS = 6000;
  let armed = null; // { block, kind, until }
  const cmdOk = () => !!(window.evani && window.evani.commons && typeof window.evani.commons.cmd === "function");
  const treeCols = () => { const s = CF.state || {}; return Array.isArray(s.tree_columns) ? s.tree_columns : (s.columns || []); };
  const say = t => { if (typeof CF.say === "function") CF.say(t); else if (typeof note === "function") note(t); };

  async function send(kind, block, name, b) {
    b.disabled = true; b.textContent = kind === "retire" ? "Starting again…" : "Putting back…";
    let a = null;
    try { a = await window.evani.commons.cmd({ type: kind === "retire" ? "block.retire" : "block.restore", block }); } catch (e) { a = { ok: false, words: String((e && e.message) || e || "it failed") }; }
    if (typeof xtMenuClose === "function") xtMenuClose();
    say(a && a.ok ? (kind === "retire" ? name + " starts again: " : name + " is back: ") + (a.words || "") : (a && a.words) || "Nothing was changed.");
    // The old page's reference store is read again, so its pictures of the item go (or come back) at once.
    if (a && a.ok && typeof loadRefStore === "function") { try { await loadRefStore(); } catch (e) { /* read again on the next change */ } }
    if (a && a.ok && typeof CF.read === "function") { try { await CF.read(); } catch (e) { /* the next state read shows it */ } }
  }

  const menu0 = xtMenuOpen;
  xtMenuOpen = function (key) {
    const r = menu0.apply(this, arguments);
    const m = document.getElementById("xtMenu"), it = xtFind(key);
    if (!m || !it || !it.t || it.t === "Mechanic" || it.t === "Mine") return r;
    const block = typeof CF.blockKeyOf === "function" ? CF.blockKeyOf(it, XT.style) : "";
    if (!block) return r;
    const name = it.name + " · " + (typeof styleName === "function" ? styleName(XT.style) : XT.style);
    const retired = ((CF.state && CF.state.retired) || {})[block] || null;
    const cols = treeCols().filter(c => c.block === block);
    const kind = retired ? "restore" : "retire";
    const label = retired ? "Put back" : "Start again…";
    const why = !cmdOk() ? "This tab can't send commands here." : retired ? "" : cols.length ? "It still has a column (" + cols.map(c => CF.columnNo(c.column)).join(", ") + "): remove it in the Workshop first." : "";
    const does = retired
      ? "Brings back what Start again set aside on " + String(retired.at || "").slice(0, 10) + ": its " + (retired.rounds || 0) + " round(s), its record, its reference pictures" + (retired.held ? " and its own files" : "") + ", exactly as they were. Asks once more first."
      : "Retires " + name + ": its rounds, its record on this PC, its reference pictures and its own files. Nothing is deleted (Put back undoes it); other styles and items are untouched. Asks once more first.";
    const sep = document.createElement("div"); sep.className = "small xtmn"; sep.setAttribute("data-sa-note", ""); sep.textContent = why || does;
    const b = document.createElement("button"); b.type = "button"; b.setAttribute("role", "menuitem"); b.setAttribute("data-sa", kind); b.textContent = label; b.title = why || does;
    if (why) b.disabled = true;
    m.appendChild(b); m.appendChild(sep);
    // The menu was placed for its first size: kept inside the window with the two new lines.
    const rc = typeof m.getBoundingClientRect === "function" ? m.getBoundingClientRect() : null;
    if (rc && rc.bottom > innerHeight - 4) m.style.top = Math.max(4, innerHeight - rc.height - 4) + "px";
    b.onclick = () => {
      if (b.disabled) return;
      const now = Date.now();
      if (!armed || armed.block !== block || armed.kind !== kind || now > armed.until) {
        armed = { block, kind, until: now + ARM_MS };
        b.textContent = kind === "retire" ? "Click again: start " + it.name + " again" : "Click again: put " + it.name + " back";
        b.classList.add("pri");
        setTimeout(() => { if (armed && armed.block === block && Date.now() > armed.until && b.isConnected) { armed = null; b.textContent = label; b.classList.remove("pri"); } }, ARM_MS + 50);
        return;
      }
      armed = null;
      void send(kind, block, name, b);
    };
    return r;
  };
})();
