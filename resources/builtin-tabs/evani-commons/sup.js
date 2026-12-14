"use strict";
/* Evani.commons v1.4.2: the supervisor (shares one scope with as1.js-as4.js, stops.js and auto.js).
   Chris, 2026-11-06, after column 10 (Shorelines) sat still for 30 minutes mid-round: "we need a fall back that if this happens then someone
   closes it down and takes over but tbh it just can not happen". Its author had posted round 3 and ended its turn, but left a long library
   build running in the background, so Evani.App kept it "working": the tab may only message a helper whose turn is over, so the review never
   reached it and nothing stepped in.
   1. Activity: every step a helper takes reaches the tab as a "progress" event (Evani.App sends one per tool call or message, at most every
      3 s), its turn's end as a "result" event, and agents.list() gives its state and turn count. Chris's rule: never stop an active helper.
      - No step and nothing running for SUP_IDLE (10 minutes, Chris's threshold): it has stalled.
      - One step still running (its note "Using …": a Bash or PowerShell command, a cargo build through run-low.mjs, a ship build, a capture)
        or a background job it waits on (waitingOn "background-job", from waitingSince) gets SUP_STEP (45 minutes) from its start. v1.4.2:
        v1.4.0 gave it only 2 minutes more, on the belief that a step can't run past 10 minutes, so a healthy author in a long build was
        stopped after about 12.
      - Before any stop the tab asks Evani.App (agents.status, at most once a minute per helper): its note there is never lost to the 3 s
        event limit, and with agents.options "activity" its lastActivityAt and steps count as activity too. With "tool-activity" (announced
        2026-11-06), runningTool { name, startedAt } marks the running step and a newer toolOutputAt (its output still advancing) is activity,
        so a step that still prints is never stopped; only 45 minutes with no output is.
      - The GPU capture lock (asset-shoot.mjs waits up to 20 minutes for it): while .evani/tmp/gpu-capture.lock is held (its holder started
        less than SUP_GPU_HOLD ago), a helper in a running step may be waiting for the card and counts as active, for up to SUP_GPU_WAIT
        past its 45 minutes.
      After a reload or a gap the clock starts again from the page's start (an active helper is never judged on missed events).
   2. A stall: the tab asks Evani.App once more (agents.status). Still working with no new turn: it stops the helper (agents.stop), frees its
      place, moves the column to its next helper id and starts the replacement with continues: <old id> (the same thread in Threads, under
      the column's parent), whose brief says: resume round N from the saved state in the old author's worktree and the column's shots, and
      never make a new reference picture. A reviewer gets the same review request again. Round output lives in the tab's state and is never
      touched; the reference stays in the tab's store.
   3. An author that ends its turn without posting is reminded once (as before); ending again without posting is a takeover too.
   4. Bounded: at most SUP_MAX takeovers per role and round. The next stall stops that column with its reason (the others carry on).
   5. Notices: each stall, takeover and stop is recorded once (LOOP.notices, a stable id per event), in the run's log, and in the
      "supervisor" read for the orchestrator; the tab has no way to message an orchestrator itself.
   6. The tab's own loop: a reconcile pass or clock step that waited on Evani.App for SUP_LOOP_STUCK is let go (each column's own locks still
      hold, so nothing starts twice), and the next pass carries on.
   7. v1.5.112, the computer queue (Evani.Dev's report, 2026-11-22: column 83's author was stopped after "46 min in one Bash step with no
      progress" while Evani.App's own checks showed it 1st in line for the computer, "not stuck", and takeover 1 of 2 was spent on queue time):
      with agents.options "computer-queue", agents.status and agents.list carry computer { state: "waiting", place, since } while a helper's
      heavy step waits its turn in Evani.App's computer queue, or { state: "running", since } while its own heavy job runs there. Either is
      waiting, not a stall: the idle clock starts again at each look (supHost), so queue time never counts toward SUP_IDLE or SUP_STEP and no
      takeover is spent on it (nor a heal.js stall flag). Said once per wait in the run's log. A helper with no queue entry is judged as before. */
let SUP_IDLE = 10 * 60 * 1000;
let SUP_STEP = 45 * 60 * 1000; // v1.4.2: one running step or background job (was 10 + 2 min)
let SUP_GPU_WAIT = 20 * 60 * 1000; // asset-shoot.mjs waits up to 20 min for the GPU capture lock (docs/ASSET_STUDIO_GUIDE.md)
let SUP_GPU_HOLD = 30 * 60 * 1000; // a lock whose holder started longer ago than this is taken as left behind (the tab can't see its heartbeat)
let SUP_LOOK_EVERY = 60 * 1000; // how often busy helpers are looked up in agents.list() (turns and state the tab may have missed)
let SUP_LOOP_STUCK = 3 * 60 * 1000;
const SUP_MAX = 2;
const SUP_NOTICES_MAX = 60;
const SUP_BOOT = Date.now();
const SUP_GPU_LOCK = ".evani/tmp/gpu-capture.lock";
const ACT = {}; // agentId -> { at, note, out }: the last step the tab saw, and its running step's last output (memory only)
const ASKED = {}; // agentId -> when the tab last asked agents.status about it (at most once per SUP_LOOK_EVERY while it waits on a step)
const GPUSAID = new Set(); // agentId: "counted as waiting for the GPU lock" said once in the log
const QSAID = new Set(); // agentId + its queue wait's start: "counted as waiting for the computer" said once in the log (v1.5.112)
const supBusy = new Set();
let supLookAt = 0, supTicking = false, supTickAt = 0, supGpu = { at: 0, held: false };

function supSeen(id, note, at) {
  if (!id) return;
  const a = ACT[id] || (ACT[id] = { at: 0, note: "" });
  a.at = Math.max(a.at, at ? Math.min(Date.now(), +at) : Date.now()); if (note != null) a.note = String(note);
}
const supHostOpt = n => { const o = typeof agOpts === "function" ? agOpts() : null; return !!(o && o.indexOf(n) >= 0); };
const supNote = X => String((ACT[X.id] && ACT[X.id].note) || X.note || "");
const supInTool = X => /^(Using |Waiting on a background job)/.test(supNote(X));
const supLimit = X => supInTool(X) ? Math.max(SUP_STEP, SUP_IDLE) : SUP_IDLE;
const supLast = X => Math.max(SUP_BOOT, (ACT[X.id] && ACT[X.id].at) || 0, +X.supSeenAt || 0);
const supIdle = X => Date.now() - supLast(X);
// v1.5.112: Evani.App's last word on its place in the computer queue (supHost), while it is fresh: waiting in line, or its heavy job running there.
const SUP_QUEUE_FRESH = 3 * 60 * 1000;
const supQueue = X => { const q = X && ACT[X.id] && ACT[X.id].queue; return q && Date.now() - q.at < SUP_QUEUE_FRESH ? q : null; };
const supQueueWords = q => q.state === "waiting" ? "waiting for the computer" + (q.place > 0 ? " (" + ordinalOf(q.place) + " in line)" : "") : "its heavy job running in the computer queue";
const ordinalOf = n => { const t = n % 100, u = n % 10; return n + (t >= 11 && t <= 13 ? "th" : u === 1 ? "st" : u === 2 ? "nd" : u === 3 ? "rd" : "th"); };
/* What Evani.App says about a busy helper (an agents.list or agents.status entry): its note (never lost to the event limit) and, when it offers
   them, its activity fields. Returns true when it showed activity the tab hadn't seen. */
function supHost(X, a) {
  if (!X || !X.id || !a) return false;
  const A = ACT[X.id] || (ACT[X.id] = { at: 0, note: "" }), was = supLast(X);
  const tool = supHostOpt("tool-activity") && a.runningTool && typeof a.runningTool.name === "string" ? a.runningTool : null;
  const job = supHostOpt("activity") && a.waitingOn === "background-job";
  if (tool) { A.note = "Using " + String(tool.name).replace(/^mcp__\w+?__/, ""); if (+tool.startedAt > 0) supSeen(X.id, null, +tool.startedAt); }
  else if (job) A.note = "Waiting on a background job" + (Array.isArray(a.jobs) && a.jobs[0] ? ": " + clip(String(a.jobs[0]), 80) : "");
  else if (typeof a.note === "string" && a.note) A.note = clip(supHostOpt("tool-activity") ? a.note.replace(/^Using /, "Used ") : a.note, 160); // with "tool-activity", no runningTool: that step has ended
  if (supHostOpt("activity")) {
    if (+a.lastActivityAt > 0) supSeen(X.id, null, +a.lastActivityAt);
    if (+a.steps > (+X.supSteps || 0)) { if (X.supSteps != null) supSeen(X.id); X.supSteps = +a.steps; }
  }
  if (tool && +a.toolOutputAt > (+A.out || 0)) { A.out = +a.toolOutputAt; supSeen(X.id, null, A.out); } // its output still advances: active
  // v1.5.112: queued for the computer, or its heavy job running in the queue: waiting, not idle (7. above). Its clock starts again now.
  const q = supHostOpt("computer-queue") && a.computer && (a.computer.state === "waiting" || a.computer.state === "running") ? a.computer : null;
  if (q) { A.queue = { state: q.state, place: Math.max(0, Math.floor(+q.place || 0)), since: +q.since || 0, at: Date.now() }; supSeen(X.id); }
  else if (A.queue) delete A.queue;
  return supLast(X) > was;
}
// The GPU capture lock (tools/bench-runner/gpu-lock.mjs, JSON { pid, started, script, hb }): held by a capture that started less than
// SUP_GPU_HOLD ago. Read at most every 30 s, and only when a running step reaches its limit. No file, or no files ability: not held.
async function supGpuHeld() {
  const now = Date.now();
  if (now - supGpu.at < 30000) return supGpu.held;
  let held = false;
  try { const f = await EV().files.read(SUP_GPU_LOCK, "text"); const l = JSON.parse(String((f && f.text) || "")); held = !!(l && +l.started > 0 && now - +l.started < SUP_GPU_HOLD); } catch (e) { held = false; }
  supGpu = { at: now, held };
  return held;
}
const supRound = (k, role, X) => role === "reviewer" ? (X.on ? X.on.round : (cur(k) ? cur(k).n : 0)) : (k.phase === "getref" ? 0 : (cur(k) ? cur(k).n : 1));
const supMin = ms => Math.max(1, Math.round(ms / 60000));
const hhmm = t => { const d = new Date(t), p = n => (n < 10 ? "0" : "") + n; return p(d.getHours()) + ":" + p(d.getMinutes()); };

function supRec(k, role, n) {
  const all = LOOP.sup || (LOOP.sup = {}), c = all[k.id] || (all[k.id] = {});
  let T = c[role];
  if (!T || T.round !== n || T.item !== itemKey(k)) T = c[role] = { round: n, item: itemKey(k), n: 0, at: 0, why: "", old: "", by: "" };
  return T;
}
function supNotice(k, role, kind, n, seq, text) {
  const id = "as-sup:" + k.id + ":" + role + ":r" + n + ":" + kind + ":" + seq;
  const l = LOOP.notices || (LOOP.notices = []);
  if (l.some(x => x.id === id)) return false; // exactly one per event, also after a reload
  l.unshift({ id, at: Date.now(), column: k.id, asset: k.n, style: styleName(k.style), role, kind, round: n, text: clip(text, 400) });
  if (l.length > SUP_NOTICES_MAX) l.length = SUP_NOTICES_MAX;
  supTell(id, "Evani.commons: " + text);
  return true;
}

/* A turn's end, or a step, the tab heard of: the helper is alive. */
function supNoteEvent(ev) {
  if (!ev || typeof ev.agentId !== "string") return;
  supSeen(ev.agentId, ev.type === "progress" ? (ev.note || "") : "");
}

/* The stop, the free place and the replacement. why: plain words for the log ("showed no activity for 10 min"). */
async function supTakeover(k, role, why, kind) {
  if (typeof allHeld === "function" && allHeld()) return false; // v1.5.125: Hold all: no takeover author or reviewer starts, the old one is not stopped
  const key = (role === "author" ? "col:" : "rev:") + k.id;
  if (supBusy.has(key) || inflight.has(key) || (role === "author" && starts.has(k.id))) return false;
  supBusy.add(key);
  // held from here (synchronously) until the replacement's start: a Go, a reconcile or a retry can't start or wake this role meanwhile
  const lockA = role === "author" ? () => starts.add(k.id) : () => inflight.add(key), freeA = role === "author" ? () => starts.delete(k.id) : () => inflight.delete(key);
  lockA(); let locked = true;
  try {
    await syncState(); k = colById(k.id) || k;
    if (!loopCol(k) || k.final || !(role === "author" ? k.st === "running" : k.st === "queued")) return false; // its round was posted (or the column stopped) meanwhile
    const X = role === "author" ? lc(k) : revOf(k), old = X.id, n = supRound(k, role, X);
    if (!old) return false;
    const T = supRec(k, role, n);
    if (T.old === old && T.by && T.by !== old) return false; // this helper was already replaced
    if (kind === "stall") supNotice(k, role, "stall", n, T.n + 1, "Column " + k.id + " (" + k.n + "): the " + role + " " + why + " in round " + n + ".");
    if (T.n >= SUP_MAX) { await supGiveUp(k, role, n, why, old); return false; }
    T.n++; T.at = Date.now(); T.why = clip(why, 160); T.old = old; T.by = "";
    const st = stat(k.id); st.takeovers = (+st.takeovers || 0) + 1;
    alog(k.id, role, "Takeover " + T.n + " of " + SUP_MAX + " in round " + n + ": the " + role + " " + why + ". The tab stopped it and starts a fresh " + role + " on the same thread" + (role === "author" ? ", from the round's saved work (same reference picture)." : " with the same review."));
    try { await EV().agents.stop(old); } catch (e) { /* already gone */ }
    let now = ""; try { const s = await EV().agents.status(old); now = String((s && s.state) || "").toLowerCase(); } catch (e) { now = "gone"; }
    if (busySt(now)) { // Evani.App could not stop it (yet): never a second helper beside a live one
      T.n--; alog(k.id, role, "The " + role + " could not be stopped yet; the tab tries again in a minute (nothing new was started).");
      X.supSeenAt = Date.now() - supLimit(X) + 60000; await saveLoop(); return false;
    }
    const gk = role + ":" + itemKey(k); LOOP.gen[gk] = (+LOOP.gen[gk] || 0) + 1;
    const F = (LOOP.retry || {})[pickKey(role, k)]; if (F) { F.next = 0; F.stopped = false; }
    const to = { at: T.at, why: T.why, round: n, old, oldRun: X.run || "", seq: T.n };
    if (role === "author") { const keep = X.notesSent; resetLC(X); X.notesSent = keep; X.contFrom = old; X.takeover = to; X.supSeenAt = 0; }
    else { Object.assign(X, freshRev()); X.contFrom = old; X.takeover = to; }
    await saveLoop(); paint(k); paintRev(); paintSum();
    freeA(); locked = false;
    if (role === "author") await startWorker(k); else await pumpReviewer(k);
    const Y = role === "author" ? lcIf(k) : revIf(k);
    if (Y && Y.id && Y.id !== old) {
      T.by = Y.id; supSeen(Y.id, "Started");
      supNotice(k, role, "takeover", n, T.n, "Column " + k.id + " (" + k.n + "): the " + role + " " + old + " " + why + "; the tab stopped it and " + Y.id + " took over round " + n + " on the same thread (takeover " + T.n + " of " + SUP_MAX + ").");
    }
    await saveLoop(); await save(); paint(k); paintRev(); paintSum();
    return true;
  } finally { if (locked) freeA(); supBusy.delete(key); }
}
async function supGiveUp(k, role, n, why, old) {
  const s = stat(k.id), text = "the " + role + " stalled again in round " + n + " after " + SUP_MAX + " takeovers (last: " + clip(why, 120) + ")";
  s.stop = { at: Date.now(), role, why: text };
  alog(k.id, role, "Column " + k.id + " stopped: " + text + ". The other columns carry on; Go on the column starts it again.");
  supNotice(k, role, "stopped", n, SUP_MAX, "Column " + k.id + " (" + k.n + ") stopped: " + text + ". Needs a look: the tab will not try again by itself.");
  try { if (old) await EV().agents.stop(old); } catch (e) { /* already gone */ }
  await stopColumn(k, "failed");
  const X = role === "author" ? lcIf(k) : revIf(k); if (X) { X.note = "Stopped with the column: " + text; X.state = "stopped"; }
  await saveLoop(); paint(k); paintRev(); paintSum();
}

/* v1.5.2, once per install: undo what the lost posts of 2026-11-06 did. Every "ended its turn twice without posting" takeover of the current round
   came from a refused save (the author had posted), so those counts go back to 0, and a column this stopped carries on from its last finished round
   (resumeCol, the same as Run again). Logged per column. */
const RECOVER_ID = "lost-posts-152";
function supRecover() {
  if (!LOOP || (LOOP.recovered || []).includes(RECOVER_ID)) return [];
  const done = [];
  S.cols.forEach(k => {
    const c = (LOOP.sup || {})[k.id], T = c && c.author, n = cur(k) ? cur(k).n : 0;
    if (T && T.n > 0 && T.round === n && /without posting/.test(T.why || "")) { const was = T.n; T.n = 0; alog(k.id, "author", "Takeover count for round " + n + " reset (" + was + " to 0): the takeovers came from posts the tab failed to save (fixed in " + TAB_VERSION + ")."); done.push(k.id); }
    const st = stat(k.id);
    if (k.st === "failed" && st.stop && /without posting/.test(st.stop.why || "")) {
      st.stop = null; k.final = null;
      if (typeof canResume === "function" && canResume(k)) { resumeCol(k); alog(k.id, "author", "Column " + k.id + " carries on from its last finished round: it was stopped by posts the tab failed to save."); if (done.indexOf(k.id) < 0) done.push(k.id); }
    }
  });
  LOOP.recovered = (LOOP.recovered || []).concat([RECOVER_ID]);
  return done;
}
/* v1.5.3, once per install: an author whose lost post was already reminded and counted before 1.5.2 (nudged and supTurn on its last turn) sat idle
   with nothing to wake it (column 11, round 9). Its reminder is cleared, so the next pass reminds it once: "If it is ready, post it now". */
const RECOVER_ID2 = "stuck-authors-153";
function supRecoverStuck() {
  if (!LOOP || (LOOP.recovered || []).includes(RECOVER_ID2)) return [];
  const done = [];
  S.cols.forEach(k => {
    const L = lcIf(k), n = cur(k) ? cur(k).n : 0;
    if (!L || !L.id || k.st !== "running" || k.phase !== "work" || busySt(L.state) || !liveSt(L.state)) return;
    if (L.nudged === n && L.supTurn === L.handled && L.handled > L.sentAt) {
      L.nudged = null; L.supTurn = null;
      alog(k.id, "author", "Round " + n + ": the author's last post was lost before " + TAB_VERSION + " and nothing was waking it; it is reminded once to post the round again.");
      done.push(k.id);
    }
  });
  LOOP.recovered = (LOOP.recovered || []).concat([RECOVER_ID2]);
  return done;
}

/* An author that ended its turn a second time without posting (it was reminded once): a takeover (as2.js reconcile). */
async function supTurnEnded(k, L, n) {
  if (L.supTurn === L.handled) return false;
  L.supTurn = L.handled;
  // v1.5.2: the author did post, but the tab could not save it (postfail, as4.js): it is reminded to post the same round again, never replaced
  let pf = null; try { pf = await EV().storage.get("postfail"); } catch (e) { pf = null; }
  const f = pf && pf[k.id];
  if (f && f.round === n && Date.now() - (+f.at || 0) < 60 * 60000 && L.pfAt !== f.at) {
    L.pfAt = f.at; L.nudged = null;
    alog(k.id, "author", "Round " + n + " was posted but the tab could not save it (" + clip(f.why || "", 120) + "): the author is asked to post it again, not replaced.");
    await nudgeWorker(k);
    return true;
  }
  await supTakeover(k, "author", "ended its turn twice without posting " + (n ? "round " + n : "the reference"), "stall");
  return true;
}

/* The clock (every tick of the visible tab or its background copy). */
async function supTick() {
  if (!VIEW || !agentsOn()) return;
  if (typeof allHeld === "function" && allHeld()) return; // v1.5.125: Hold all: helpers already working are left alone (no stop, no takeover)
  const now = Date.now();
  // 6. the tab's own loop: a pass stuck on an answer that never came is let go
  if (reconciling && reconAt && now - reconAt > SUP_LOOP_STUCK) {
    const waited = now - reconAt; reconciling = false; reconAt = 0;
    alog(0, "", "The tab's loop waited " + supMin(waited) + " min for Evani.App and was let go; it carries on (nothing is started twice).");
    supLoopNotice("loop"); saveLoop(); reconcile(true); return;
  }
  if (autoBusy && autoAt && now - autoAt > SUP_LOOP_STUCK) { autoBusy = false; autoAt = 0; alog(0, "", "The tab's clock waited too long for Evani.App and was let go; it carries on."); supLoopNotice("clock"); saveLoop(); }
  supRetell(now); // v1.4.2: a notice Evani.App couldn't take yet (its rate limit, a busy chat) is tried again
  if (supTicking && now - supTickAt < SUP_LOOP_STUCK) return;
  if (!autoOn() || LOOP.pause) return; // a paused run (no new helper could start) or no unattended run: nothing to take over
  supTicking = true; supTickAt = now;
  try {
    const watch = [];
    S.cols.forEach(k => {
      if (!loopCol(k) || k.final) return;
      const L = lcIf(k), R = revIf(k);
      if (k.st === "running" && L && L.id && busySt(L.state) && !L.block && !L.busy && !starts.has(k.id) && !inflight.has("col:" + k.id)) watch.push([k, "author", L]);
      if (k.st === "queued" && R && R.id && busySt(R.state) && R.on && !R.block && !R.busy && !inflight.has("rev:" + k.id)) watch.push([k, "reviewer", R]);
    });
    if (!watch.length) return;
    let stepped = false; // each watched helper's last step, kept in the loop record at most once a minute (the "supervisor" read)
    watch.forEach(([, , X]) => { const t = ACT[X.id] && ACT[X.id].at; if (t && t - (+X.stepAt || 0) >= 60000) { X.stepAt = t; stepped = true; } });
    if (stepped) saveLoop();
    // look the busy ones up now and then: a new turn or a changed state the tab missed counts (and a missed end is taken now)
    const near = watch.some(([, , X]) => supIdle(X) >= supLimit(X) / 2);
    if (near && now - supLookAt >= SUP_LOOK_EVERY) {
      supLookAt = now;
      let list = null; try { list = await listAgents(); } catch (e) { list = null; }
      if (list) {
        const byId = {}; list.forEach(a => { if (a && a.agentId) byId[a.agentId] = a; });
        let changed = false;
        watch.forEach(([, , X]) => {
          const a = byId[X.id]; if (!a) return;
          supHost(X, a); // v1.4.2: its note, and the host's activity fields when it offers them
          if ((+a.turns || 0) > (+X.supTurns || 0)) { if (X.supTurns != null) supSeen(X.id); X.supTurns = +a.turns || 0; }
          if (a.state && String(a.state).toLowerCase() !== String(X.state).toLowerCase()) { takeResult(X, a); X.state = a.state; supSeen(X.id); changed = true; }
        });
        if (changed) { await saveLoop(); S.cols.forEach(paint); paintRev(); await reconcile(false); return; }
      }
    }
    for (const [k, role, X] of watch) {
      if (supIdle(X) < SUP_IDLE) continue; // a step in the last 10 min: active
      // v1.4.2: quiet for 10 min. Inside a running step's 45 min it is only looked up (once a minute); a stop is never decided on events alone
      if (now - (ASKED[X.id] || 0) < SUP_LOOK_EVERY) continue;
      ASKED[X.id] = now;
      let a = null; try { a = await EV().agents.status(X.id); } catch (e) { a = null; }
      if (a && (!busySt(a.state) || (+a.turns || 0) > (+X.handled || 0))) { takeResult(X, a); if (a.state) X.state = a.state; supSeen(X.id); await saveLoop(); await reconcile(false); continue; } // its turn ended: the usual path
      if (a) supHost(X, a);
      const q = supQueue(X);
      if (q) { // v1.5.112: waiting for the computer (or its heavy job runs in the queue): never a stall, never a takeover
        const said = X.id + ":" + q.state + ":" + q.since;
        if (!QSAID.has(said)) { QSAID.add(said); alog(k.id, role, "The " + role + " has been quiet for a while, but Evani.App says it is " + supQueueWords(q) + (q.since ? " since " + hhmm(q.since) : "") + ": counted as waiting, not stalled (no takeover)."); }
        continue;
      }
      if (supIdle(X) < supLimit(X)) continue; // new activity, or a step or a background job still inside its 45 min
      const inStep = supInTool(X), n0 = supNote(X), what = /^Using /.test(n0) ? n0.slice(6) : n0.replace(/^Waiting on a/, "waiting on a");
      if (inStep && supIdle(X) < SUP_STEP + SUP_GPU_WAIT && await supGpuHeld()) { // it may be waiting for the graphics card: active
        if (!GPUSAID.has(X.id)) { GPUSAID.add(X.id); alog(k.id, role, "The " + role + " has been in one step for " + supMin(supIdle(X)) + " min while the GPU capture lock is held: counted as waiting for the card (up to " + supMin(SUP_GPU_WAIT) + " min more)."); }
        continue;
      }
      if (typeof healHold === "function" && healHold(k, role, X, a)) { await saveLoop(); paint(k); paintRev(); continue; } // v1.5.50: woken, no step of its own yet: flagged stalled (place freed), not stopped (heal.js)
      const mins = supMin(supIdle(X));
      const why = inStep ? "sat in one step (" + clip(what.trim(), 60) + ") for " + mins + " min with no sign of progress" : "showed no activity for " + mins + " min";
      await supTakeover(k, role, why + (role === "author" && feedbackDue(k, X) ? " (its review was waiting for it)" : ""), "stall");
    }
  } finally { supTicking = false; }
}
function supLoopNotice(what) {
  const l = LOOP.notices || (LOOP.notices = []), id = "as-sup:tab:" + what + ":" + Math.floor(Date.now() / 600000);
  if (l.some(x => x.id === id)) return;
  l.unshift({ id, at: Date.now(), column: 0, role: "tab", kind: "tab-stall", round: 0, text: "The Evani.commons tab's own " + what + " waited too long for Evani.App and was let go; it carries on." });
  if (l.length > SUP_NOTICES_MAX) l.length = SUP_NOTICES_MAX;
  supTell(id, "Evani.commons: " + l[0].text);
}
// The orchestrator, told once per notice id, when this Evani.App offers evani.notify (agents.options "notify"; a bridge without the options list:
// when it has evani.notify); else the "supervisor" read only. v1.4.2: a notice it couldn't take yet (notice-rate: 6 per 10 min, a busy chat)
// keeps told: false and is tried again after its retryAfterMs (supRetell); a repeat of a sent id is dropped by Evani.App (duplicate).
const supCanTell = () => { const E = EV(), o = typeof agOpts === "function" ? agOpts() : null; return !!(E && typeof E.notify === "function" && (!o || o.indexOf("notify") >= 0)); };
function supTell(id, text) {
  if (!supCanTell()) return;
  const n = (LOOP.notices || []).find(x => x.id === id); if (n) { n.told = false; delete n.tellAt; }
  const failed = e => { if (n) { const w = e && e.data && +e.data.retryAfterMs; n.tellAt = Date.now() + (w > 0 ? w : 60000); saveLoop(); } };
  try { Promise.resolve(EV().notify({ id, text: clip(text, 600) })).then(r => { if (!n) return; if (r && (r.sent || r.duplicate)) { n.told = true; saveLoop(); } else failed(null); }, failed); } catch (e) { failed(e); }
}
function supRetell(now) {
  const l = LOOP.notices || []; if (!l.length || !supCanTell()) return;
  for (let i = l.length - 1; i >= 0; i--) { const n = l[i]; if (n.told === false && +n.tellAt > 0 && now >= +n.tellAt && now - (+n.at || 0) < 6 * 3600000) { supTell(n.id, "Evani.commons: " + n.text); return; } } // the oldest waiting one, one per tick
}

/* What the column shows (as3.js): a takeover in this round. */
function supLines(k) {
  let h = "";
  ["author", "reviewer"].forEach(role => {
    const T = ((LOOP.sup || {})[k.id] || {})[role], X = role === "author" ? lcIf(k) : revIf(k);
    if (!T || !T.n || !T.at || T.item !== itemKey(k)) return;
    if (role === "author" && cur(k) && T.round !== supRound(k, role, X || {}) && k.st !== "failed") return; // an older round's: not shown
    h += '<div class="step warn">↻ <span>Taken over at ' + esc(hhmm(T.at)) + ": the " + role + " " + esc(T.why) + ". A fresh " + role + " carries on round " + T.round + " on the same thread (takeover " + T.n + " of " + SUP_MAX + ").</span></div>";
  });
  return h;
}
const supBrief = (k, L) => {
  const T = L && L.takeover; if (!T || !T.old) return [];
  const n = supRound(k, "author", L); if (T.round !== n) return [];
  const old = workerFolder(k, T.oldRun);
  return [
    "TAKEOVER (round " + n + ")",
    "- You take over this column from its previous author (" + T.old + "): " + T.why + ", so the tab stopped it. Its thread is yours now.",
    "- Resume round " + n + " from its saved state, never from scratch: its worktree " + wtPath(k, old) + " (branch asset-studio/" + old.replace(/^as-/, "") + ") is yours now. Work in it instead of making a new worktree: check git status, keep and commit its uncommitted changes first, then carry on. Its pictures so far are in " + absPath(".evani/shots/asset-studio/col" + k.id + "/") + ".",
    "- Don't make a new reference picture: use the stored one named below.",
    "- If " + joinP(colWt(k), "fold.lock") + " names this column's previous author or its run (" + (T.oldRun || "?") + "), it is yours: finish or undo that fold, then release the lock as DECISIONS.md says.",
    "- First stop any process the previous author left running for this column (check by its exact PID in its logs; never by name), so nothing of its runs beside you.",
    ""
  ];
};
// What the orchestrator (or any agent) reads: custom_tab_read tab "asset-studio" read "supervisor". It runs in Evani.App's hidden copy too, so it
// reads the stored loop record (lp), never the hidden copy's own (empty) one; a helper's last step there is its stored stepAt (saved once a minute).
function supRead(lp) {
  const P = lp && lp.v === 1 ? lp : LOOP;
  const idleOf = X => { const t = Math.max((ACT[X.id] && ACT[X.id].at) || 0, +X.stepAt || 0); return t ? Math.floor((Date.now() - t) / 60000) : null; };
  return {
    rule: "A helper with no step and nothing running for " + supMin(SUP_IDLE) + " min is stopped and replaced on the same thread; one step still running (a command, a build, a capture) or a background job gets " + supMin(SUP_STEP) + " min, never stopped while Evani.App shows its output advancing, and up to " + supMin(SUP_GPU_WAIT) + " min more while the GPU capture lock is held; time waiting for the computer queue, or with its heavy job running there, never counts; an author that ends twice without posting is replaced too. At most " + SUP_MAX + " takeovers per round, then the column stops.",
    notices: (P.notices || []).slice(0, 30).map(x => { const o = plain(x); delete o.told; delete o.tellAt; return o; }),
    columns: S.cols.filter(k => k.mode === "live").map(k => {
      const L = (P.cols || {})[k.id], R = (P.revs || {})[k.id], c = (P.sup || {})[k.id] || {};
      const one = (role, X) => { // only declared, non-empty fields (Evani.App passes on a read only when it fits the manifest)
        const o = { agent: String(X.id), state: String(X.state || ""), takeovers_this_round: c[role] && c[role].round === supRound(k, role, X) ? +c[role].n || 0 : 0 };
        const m = busySt(X.state) ? idleOf(X) : 0; if (m != null) o.idle_min = m;
        const w = busySt(X.state) ? supNote(X) : ""; if (/^(Using |Waiting on a background job)/.test(w)) o.waiting_on = clip(w, 120); // v1.4.2: a running step or job (this page's view)
        const q = busySt(X.state) ? supQueue(X) : null; if (q) o.waiting_on = clip(supQueueWords(q).replace(/^./, c => c.toUpperCase()) + (q.since ? " since " + new Date(q.since).toISOString().slice(11, 16) + " UTC" : "") + ": not stalled", 120); // v1.5.112
        if (X.stall && X.stall.id === X.id && busySt(X.state)) o.stalled = clip("since " + new Date(X.stall.at).toISOString().slice(11, 16) + " UTC: " + X.stall.why, 240); // v1.5.50 (heal.js): flagged, its place freed
        return o;
      };
      const out = { column: k.id, asset: String(k.n), status: String(k.st || ""), round: cur(k) ? cur(k).n : 0 };
      if (L && L.id) out.author = one("author", L);
      if (R && R.id) out.reviewer = one("reviewer", R);
      return out;
    })
  };
}
