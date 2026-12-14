/* v1.5.6 "Stop all after this round" (Chris, 2026-11-06: "stop all of the modelling work at the end of the next round for all of the work,
   and save where they get to"). One switch, in its own storage key "finish" ({ on, at, by }) so no board merge can drop it; the owner's
   button or the agent action stop_after_round turns it on or off.
   While it is on:
   - every review that lands at or after the moment it was turned on ends its column (after the goal and max-round rules): the column stops
     with "Stopped by Chris after this round", the author gets the review as the final one (fold if it beats the library, then end);
   - a column in the middle of a round finishes that round (posted, reviewed); a column between rounds does one more;
   - a column that never started an author (waiting for its first place, or still making its reference) is stopped now and doesn't start;
   - Go and Go all start nothing new. Turning it off (the same button) lets Go or Go all carry on every column from its last finished round.
   Nothing is deleted: the board, rounds, scores, reviews, references and pictures stay as they are. */
let FIN = null;
const finishOn = () => !!(FIN && FIN.on && +FIN.at > 0);
const FIN_WHY = "Stopped by Chris after this round";
async function loadFinish() { try { const v = await window.evani.storage.get("finish"); FIN = v && typeof v === "object" ? v : null; } catch (e) { /* keep the last one read */ } return FIN; }
async function setFinish(on, by) {
  const v = on ? { on: true, at: Date.now(), by: String(by || "Chris").slice(0, 40) } : { on: false, at: 0, off_at: Date.now(), by: String(by || "Chris").slice(0, 40) };
  if (!(await setTry("finish", v))) throw new Error("Evani.commons could not save the stop-after-this-round switch (" + clip((SAVE_ERR && SAVE_ERR.message) || "refused", 120) + ").");
  FIN = v; return v;
}
// stopRule's extra rule: a review at or after the switch ends the column.
function finishStops(k, r) {
  if (!finishOn() || !r || !(+r.reviewedAt >= +FIN.at)) return false;
  k.st = "stopped"; k.final = "stopped"; k.phase = ""; k.stopWhy = FIN_WHY; k.stepNote = FIN_WHY;
  return true;
}
// A column that never started an author: nothing of its round exists yet, so it doesn't start.
function neverStarted(k) {
  if (!(k.mode === "live" && k.st === "running")) return false;
  if (k.phase === "getref") return !storedRef(k);
  const r = cur(k), L = typeof lcIf === "function" ? lcIf(k) : null;
  if (!r || r.steps != null || r.score != null || k.rounds.length > 1) return false;
  if (L && (L.id || (typeof startPending === "function" && startPending(L)))) return false;
  return !(typeof starts !== "undefined" && starts.has(k.id));
}
/* v1.5.41 (Chris, 10 Nov: "Run again and Go is not working"): the switch stayed on after every column had stopped (a helper turned it on
   for the owner's stop on 9 Nov), so each Go was turned away with a note the column never drew. Now:
   - the owner's own Go, Run again or Go all, when no column is running, queued or has a helper at work, switches it off (the stop has done
     its job; logged) and starts as normal (the owner-confirmed default: a leftover lock from an earlier stop is cleared by the next Go);
   - while a column is still finishing its round, Go says so on the column (k.goWhy, drawn by paint) with the one button that carries on.
   Other starts (agents, building blocks, trials) still never switch it off. */
const finishBusyCols = () => S.cols.filter(k => k.st === "running" || k.st === "queued" ||
  (typeof loopCol === "function" && loopCol(k) && ((typeof colBusy === "function" && colBusy(k)) || (typeof workerBusy === "function" && typeof revIf === "function" && workerBusy(revIf(k))))));
const finishSpent = () => finishOn() && !finishBusyCols().length;
function finishGoWhy() {
  const b = finishBusyCols().map(k => "#" + k.id), many = b.length > 1;
  return "“Stop all after this round” is on" + (b.length ? " and column" + (many ? "s " : " ") + b.join(", ") + (many ? " are" : " is") + " still finishing a round" : "") +
    ". Press “Stopping after this round · Undo” at the top to carry on now" + (b.length ? ", or press Go again once " + (many ? "they have" : "it has") + " stopped." : ".");
}
const finishLeftNote = s => typeof s === "string" && s.indexOf(FIN_WHY + ": switch it off") === 0; // begin()'s old refusal note
function finishClearNotes() { S.cols.forEach(k => { delete k.goWhy; if (finishLeftNote(k.stepNote)) k.stepNote = ""; }); }
// The owner's Go (column, Run again, Go all): ends a spent switch at once (synchronously, so the start stays inside the click). True when it did.
function finishEndForGo(by) {
  if (!finishSpent() || (typeof agentsOn === "function" && !agentsOn())) return false;
  const v = { on: false, at: 0, off_at: Date.now(), by: String(by || "Chris").slice(0, 40), why: "every column had stopped" };
  FIN = v;
  setTry("finish", v).then(ok => { if (!ok) note("Evani.commons could not save the stop-after-this-round switch as off (" + clip((SAVE_ERR && SAVE_ERR.message) || "refused", 120) + ")."); }).catch(() => {});
  const had = S.cols.filter(k => k.goWhy || finishLeftNote(k.stepNote));
  paintFinish(); finishClearNotes(); had.forEach(k => paint(k)); // the other columns' "switch it off" reasons go at once too
  if (typeof alog === "function") alog(0, "", "Stop after this round: switched off by your Go (every column had already stopped). Go carries on.");
  saveLoop();
  return true;
}
let finBusy = false, finAt = 0;
async function finishTick(force) {
  if (!VIEW || finBusy) return;
  const now = Date.now(); if (!force && now - finAt < 5000) return;
  finAt = now; finBusy = true;
  try {
    const was = finishOn(); await loadFinish();
    if (was !== finishOn()) { paintFinish(); if (!finishOn()) { finishClearNotes(); S.cols.forEach(paint); } } // switched off elsewhere (an agent, another window): the "switch it off" reasons go
    if (!finishOn() || (typeof agentsOn === "function" && !agentsOn())) return;
    for (const k0 of S.cols.slice()) {
      const k = colById(k0.id); if (!k || !neverStarted(k)) continue;
      await stopColumn(k, "stopped");
      const kk = colById(k.id) || k; kk.stopWhy = FIN_WHY; kk.stepNote = FIN_WHY + " (it hadn't started)";
      if (typeof alog === "function") alog(kk.id, "author", FIN_WHY + ": column " + kk.id + " hadn't started its round yet, so it doesn't start. Go carries on once the switch is off.");
      await save(); paint(kk);
    }
  } finally { finBusy = false; }
}
function paintFinish() {
  const b = document.getElementById("finishAll"); if (!b) return;
  const on = finishOn();
  b.textContent = on ? "Stopping after this round · Undo" : "Stop all after this round";
  b.title = on ? "Every column stops once its current round is reviewed. Press to undo: Go then carries on as before." : "Every column finishes the round it is on (posted and reviewed), then stops. Nothing is lost; press again to undo.";
  b.classList.toggle("on", on);
}
function finishBoot() {
  const b = document.getElementById("finishAll");
  if (b) b.onclick = async () => { try { await setFinish(!finishOn(), "Chris"); paintFinish(); if (typeof alog === "function") alog(0, "", finishOn() ? FIN_WHY + ": switched on. Every column stops once its current round is reviewed." : "Stop after this round: switched off. Go or Go all carries on every column."); await saveLoop(); finishTick(true); if (!finishOn()) finishClearNotes(); S.cols.forEach(paint); save(); } catch (e) { note(String((e && e.message) || e)); } };
  loadFinish().then(() => { paintFinish(); finishTick(true); });
}
