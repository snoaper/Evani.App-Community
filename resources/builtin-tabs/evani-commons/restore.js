/* v1.5.30: removed columns can come back.
   2026-11-08 11:25 UTC: 22 columns (#6, #7, #19-#37, #39) left the board in about 12 seconds, in board order, each by a click on its ✕
   (Evani.App logged the helper stops as clicks). One click removed a column at once, the board closed the gap, and the next column's ✕
   slid under the pointer, so a run of clicks emptied the board. The removed columns' rounds were not kept anywhere on the board, and every
   copy unions the 'removed' list (as1.js mergeFacts), so nothing could bring one back.
   Now:
   1. ✕ only asks: the column shows "Remove #N …? [Remove] [Keep]" with Remove away from the ✕; a second click on the ✕ means Keep. A run of
      clicks on the same spot never removes anything.
   2. A removed column goes to the "trash" storage key (the newest TRASH_MAX, within TRASH_BYTES; round pictures stay in their own keys).
   3. "Removed columns" under the header lists them with Restore; the restore_columns action does the same for agents, from the trash or from a
      board copy in the project (from: a storage.json or a board {cols}). A restored column comes back stopped, never started.
   4. S.removedAt / S.restored record when each column left and came back; the newer one wins in every copy's merge, so a copy that still has
      the old 'removed' list doesn't remove it again (a column in 'removed' without a time counts as removed long ago). */
const TRASH_KEY = "trash", TRASH_MAX = 40, TRASH_BYTES = 200000;
const RESTORE_NOTE = "Restored after it was removed; press Go to continue.";

// The ids that stay removed after merging another copy's board (st) into this one: newest of removed-at and restored-at wins.
function mergeRemoved(st) {
  const ra = Object.assign({}, (st && st.removedAt) || {}), rs = Object.assign({}, (st && st.restored) || {});
  Object.entries(S.removedAt || {}).forEach(([id, t]) => { if (!(+ra[id] >= +t)) ra[id] = +t; });
  Object.entries(S.restored || {}).forEach(([id, t]) => { if (!(+rs[id] >= +t)) rs[id] = +t; });
  const out = new Set();
  [].concat(S.removed || [], (st && st.removed) || []).forEach(id => { if (!(+rs[id] > (+ra[id] || 0))) out.add(id); });
  Object.keys(ra).forEach(id => { if (+ra[id] > (+rs[id] || 0)) out.add(+id); });
  if (Object.keys(ra).length) S.removedAt = ra;
  if (Object.keys(rs).length) S.restored = rs;
  return out;
}
// What the stored board (st) still counts as removed once this copy's restores are taken into account (as1.js factsMissing).
function storedRemoved(st) {
  const rs = Object.assign({}, (st && st.restored) || {}), ra = Object.assign({}, (st && st.removedAt) || {});
  Object.entries(S.restored || {}).forEach(([id, t]) => { if (!(+rs[id] >= +t)) rs[id] = +t; });
  return new Set(((st && st.removed) || []).filter(id => !(+rs[id] > (+ra[id] || 0))));
}

const trashSnap = k => JSON.parse(JSON.stringify(k, (f, v) => f === "timer" || (f === "pic" && typeof v === "string") ? undefined : v));
async function trashRead() { let t = null; try { t = await window.evani.storage.get(TRASH_KEY); } catch (e) { t = null; } return t && Array.isArray(t.items) ? t : { v: 1, items: [] }; }
async function trashWrite(t) {
  t.items = t.items.slice(-TRASH_MAX);
  while (t.items.length > 1 && byteLen(JSON.stringify(t)) > TRASH_BYTES) t.items.shift(); // the oldest go first
  return setTry(TRASH_KEY, t);
}
// ✕ removed this column: stamp the time (the merge rule above) and keep a copy in the trash. The board change itself is as3.js's.
async function trashCol(k) {
  if (typeof pcDropped === "function") pcDropped(k); // v1.5.73: a pinned column leaves the chat too, inside the owner's Remove click (pinchat.js)
  const now = Date.now();
  S.removedAt = Object.assign({}, S.removedAt || {}, { [k.id]: now });
  if (S.restored) delete S.restored[k.id];
  const t = await trashRead();
  t.items = t.items.filter(x => x && x.col && x.col.id !== k.id).concat([{ at: now, col: trashSnap(k) }]);
  if (!(await trashWrite(t))) note("Removed #" + k.id + ", but its copy for Restore could not be kept (" + clip((SAVE_ERR && SAVE_ERR.message) || "storage refused it", 120) + ").");
  paintRemoved();
}

// ✕ asks first. go() is the removal itself (as3.js); it runs only from the Remove button of this bar.
function removeAsk(k, el, go) {
  const open = el.querySelector("[data-rmask]");
  if (open) { open.remove(); return; } // the ✕ again: Keep
  const sc = k.rounds.filter(r => r && r.score != null).map(r => r.score), best = sc.length ? Math.max.apply(null, sc) : null;
  const bar = document.createElement("div"); bar.className = "rmask"; bar.setAttribute("data-rmask", "1"); bar.setAttribute("role", "alertdialog");
  bar.innerHTML = '<span>Remove #' + k.id + " " + esc(k.n) + (k.rounds.length ? " (" + k.rounds.length + " round" + (k.rounds.length === 1 ? "" : "s") + (best != null ? ", best " + best.toFixed(1) : "") + ")" : "") +
    "? It stops its helpers; Removed columns can bring it back.</span>" + '<span class="rmbtns"><button class="bad" data-rmyes>Remove</button><button data-rmno>Keep</button></span>';
  bar.querySelector("[data-rmno]").onclick = () => bar.remove();
  bar.querySelector("[data-rmyes]").onclick = () => { bar.remove(); go(); };
  const hd = el.querySelector(".hd"); if (hd && hd.parentNode) hd.parentNode.insertBefore(bar, hd.nextSibling); else el.appendChild(bar); // v1.5.82: .hd sits in the column's .wsrest box
}

// Bring removed columns back. ids: column numbers; src: a board copy ({cols}) for columns the trash doesn't hold. Returns what it did.
async function restoreCols(ids, src, opts) {
  const O = opts || {}, t = await trashRead(), now = Date.now(), out = [];
  const fromTrash = id => { const x = t.items.filter(i => i && i.col && i.col.id === id).pop(); return x ? x.col : null; };
  const fromCopy = id => (src && Array.isArray(src.cols) ? src.cols.find(c => c && c.id === id) : null) || null;
  for (const id of ids) {
    if (colById(id)) { out.push({ column: id, outcome: "already on the board" }); continue; }
    const c = fromTrash(id) || fromCopy(id);
    if (!c || !Array.isArray(c.rounds)) { out.push({ column: id, outcome: "not found in the trash" + (src ? " or the copy" : "") }); continue; }
    const k = JSON.parse(JSON.stringify(c)); delete k.timer;
    if (!Array.isArray(k.steps)) k.steps = []; if (!k.mode) k.mode = "live"; if (!k.style) k.style = "photoreal"; if (k.lastScore === undefined) k.lastScore = null; // an older copy's column: newCol's fields (as1.js)
    k.rounds.forEach(r => { if (r && !Array.isArray(r.userNotes)) r.userNotes = []; });
    // Always back stopped, whatever its copy said (v1.5.103): a copy's "max rounds" or "failed" end, or its owner-Run time, series and
    // restarts, would let an agent's restart_column or loop_trial start it without the owner's own Run again (restartcol.js rcOwnerOnly).
    k.st = "stopped"; k.final = "stopped"; k.phase = ""; k.stopWhy = O.note || RESTORE_NOTE; delete k.stopKind;
    delete k.ownerRunAt; delete k.seriesFrom; delete k.series; delete k.restarts; delete k.stopBy;
    if (O.clearTrials) { delete k.loop; delete k.noise; }
    else { if (k.loop && !k.loop.done) delete k.loop.trial; if (k.noise && !k.noise.done) delete k.noise; } // a trial or noise check that was under way doesn't carry on by itself
    k.stepNote = O.note || RESTORE_NOTE; k.restoredAt = now;
    S.cols.push(k);
    S.restored = Object.assign({}, S.restored || {}, { [id]: now });
    const sc = k.rounds.filter(r => r && r.score != null).map(r => r.score);
    out.push({ column: id, outcome: "restored", asset: k.n, style: k.style, status: k.st, rounds: k.rounds.length, best_score: sc.length ? Math.max.apply(null, sc) : null });
  }
  const back = new Set(out.filter(x => x.outcome === "restored").map(x => x.column));
  S.removed = (S.removed || []).filter(id => !back.has(id));
  S.queue = (S.queue || []).filter(q => !back.has(q.col));
  return out;
}

// restore_columns (agents): columns [n...], from: a project path to a board copy (storage.json of the tab, or a board {cols}).
async function restoreAction(a) {
  const ids = Array.isArray(a && a.columns) ? a.columns.map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 60) : [];
  if (!ids.length) throw new Error("columns: give the column numbers to bring back");
  let src = null;
  if (a.from) {
    const p = String(a.from).replace(/\\/g, "/");
    if (!/^[\w.\-/ ]+\.json$/.test(p) || p.includes("..")) throw new Error("from: a .json path inside the project");
    if (!filesOn() && typeof refreshAbilities === "function") await refreshAbilities(); // a hidden copy hasn't asked yet (as add_column does)
    if (!filesOn()) throw new Error("from needs the tab's files permission");
    let j; try { j = JSON.parse((await EV().files.read(p, "text")).text); } catch (e) { throw new Error("from: could not read " + p + " (" + clip((e && e.message) || e, 120) + ")"); }
    src = boardOf(j);
    if (!src) throw new Error("from: " + p + " holds no board (a tab storage.json or a board with cols)");
  }
  let res = null;
  await withState(() => null, false);
  res = await restoreCols(ids, src, { note: a.note ? String(a.note).slice(0, 300) : "", clearTrials: !!a.clear_trials });
  const ok = await save();
  if (!ok) throw new Error("Evani.commons could not save the restore, so nothing changed (" + clip((SAVE_ERR && SAVE_ERR.message) || "the save was refused", 160) + "). Try again in a minute.");
  if (VIEW) { renderCols(); paintAll(); }
  paintRemoved();
  return { ok: true, columns: res, note: "Restored columns are stopped; nothing started and nothing was sent. Go carries a column on from its last round." };
}
// A board from a tab storage.json (whole or in parts) or a plain board.
function boardOf(j) {
  if (!j || typeof j !== "object") return null;
  if (Array.isArray(j.cols)) return j;
  const p = j.state;
  if (p && Array.isArray(p.cols)) return p;
  if (p && p.parts > 0) { let txt = ""; for (let i = 0; i < p.parts; i++) { const x = j[PART_KEY(p.ver, i)]; if (typeof x !== "string") return null; txt += x; } try { const s = JSON.parse(txt); return Array.isArray(s.cols) ? s : null; } catch (e) { return null; } }
  return null;
}

// The page: "Removed columns (N)" under the header, each with Restore.
let REMOVED_OPEN = false;
async function paintRemoved() {
  if (!VIEW) return;
  const box = document.getElementById("removedBar"); if (!box) return;
  const t = await trashRead(), items = t.items.filter(x => x && x.col && !colById(x.col.id)).reverse();
  box.hidden = !items.length;
  if (!items.length) { box.innerHTML = ""; return; }
  box.innerHTML = '<button class="lk" data-rmlist aria-expanded="' + REMOVED_OPEN + '">Removed columns (' + items.length + ") " + (REMOVED_OPEN ? "▴" : "▾") + "</button>" +
    (REMOVED_OPEN ? '<ul class="rmlist">' + items.map(x => { const k = x.col, sc = (k.rounds || []).filter(r => r && r.score != null).map(r => r.score);
      return '<li><span>#' + k.id + " " + esc(k.n) + " · " + esc(typeof styleName === "function" ? styleName(k.style) : k.style || "") + " · " + (k.rounds || []).length + ((k.rounds || []).length === 1 ? " round" : " rounds") +(sc.length ? ", best " + Math.max.apply(null, sc).toFixed(1) : "") +
        ' <span class="small">removed ' + new Date(x.at).toLocaleString() + "</span></span>" + '<button data-rmback="' + k.id + '">Restore</button></li>'; }).join("") + "</ul>" : "");
  box.querySelector("[data-rmlist]").onclick = () => { REMOVED_OPEN = !REMOVED_OPEN; paintRemoved(); };
  box.querySelectorAll("[data-rmback]").forEach(b => { b.onclick = async () => {
    b.disabled = true; await syncState();
    const r = await restoreCols([+b.getAttribute("data-rmback")], null, {});
    await save(); renderCols(); paintAll(); paintRemoved();
    if (r[0] && r[0].outcome !== "restored") note("#" + r[0].column + ": " + r[0].outcome);
  }; });
}

(function restoreRegister() {
  const E = typeof window !== "undefined" && window.evani;
  if (E && typeof E.handleAction === "function") E.handleAction("restore_columns", a => restoreAction(a || {}));
  if (E && typeof E.on === "function") E.on("changed", () => { paintRemoved(); });
  if (typeof document !== "undefined") setTimeout(() => { paintRemoved(); }, 1500);
})();
