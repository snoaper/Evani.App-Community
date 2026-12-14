/* Evani.commons 1.5.127 (the clean rebuild's step A-12): the page's only part in the new flow's four calls.
   The flow itself runs in Evani.App (src/main/commons/): this file holds no logic and keeps no state. It hands each
   call on, unchanged, and hands the answer back:
     read   state           -> evani.commons.state()          everything a view draws, and which versions are running
     read   attention       -> evani.commons.state({ view: "attention" })  only the columns that need attention (1.5.194)
     action cmd             -> evani.commons.cmd(args)        one command (go, stop, hold, lift, column.add, column.remove, retry)
     action round_built     -> evani.commons.roundBuilt(args) an author's done-proof, with the step id its brief gave it
     action round_reviewed  -> evani.commons.roundReviewed(args) a reviewer's done-proof
     action scene_reply     -> evani.commons.sceneReply(args)  a community scene's AI helper answers (1.5.143)
     action scene_cmd       -> evani.commons.sceneWork(args)   that helper reads and changes its own scene (1.5.174)
   Evani.App knows who is calling from its own record of the call, never from an argument, so nothing here adds one.
   While the setting commons.flow is "old" (the default) state answers { flow: "old", versions } and the rest is refused.
   1.5.129: cmd also takes { type: "migration", mode: "dry-run" } (the manifest allows no other mode). The bridge still adds
   and removes nothing: Evani.App's switchOver.ts answers it, reads the old stores and writes only a report.
   1.5.130 (the owner's switch-over answer): cmd also takes { type: "migration", mode: "real", why } and
   { type: "switch", to: "new" | "old", why }, handed on unchanged like every other command. Evani.App decides who may
   (the owner, or the orchestrator with his words) and keeps Hold all on. */
(function () {
  const E = window.evani;
  if (!E || typeof E.handleAction !== "function" || typeof E.handleRead !== "function") return;
  const off = { ok: false, code: "flow-off", words: "This Evani.App has no new Evani.commons flow: nothing was changed" };
  const pass = name => async a => {
    const c = window.evani && window.evani.commons;
    if (!c || typeof c[name] !== "function") return off;
    try { return await c[name](a || {}); }
    catch (e) { return { ok: false, code: "error", words: String((e && e.message) || e).slice(0, 300) }; }
  };
  E.handleRead("state", pass("state"));
  // 1.5.194: "attention" is the same state call with view "attention": Evani.App answers it small, with only the Workshop's
  // blocked, failed and needs-you columns (src/shared/commonsAttention.ts). Evani.Dev's whole state had grown past the custom
  // tab answer cap, so an agent could read nothing of it. Still no logic here: the arguments go on unchanged.
  E.handleRead("attention", a => pass("state")(Object.assign({}, a || {}, { view: "attention" })));
  E.handleAction("cmd", pass("cmd"));
  E.handleAction("round_built", pass("roundBuilt"));
  E.handleAction("round_reviewed", pass("roundReviewed"));
  // 1.5.143 (Build your own scene): a community scene's AI helper answers the owner. Handed on unchanged; Evani.App takes
  // it only from that scene's own helper, by its own record of the call.
  E.handleAction("scene_reply", pass("sceneReply"));
  // 1.5.174: the same helper's scene commands (read, blocks, pictures, edit, check, show). Evani.App does the file work and
  // holds each call to that helper's own scene, by its own record of the call.
  E.handleAction("scene_cmd", pass("sceneWork"));
})();
