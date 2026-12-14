/* v1.5.7: extras for when this bundle runs as Evani.App's built-in Evani.commons tab. Older hosts lack both and the tab works as before.
   - Storage notices follow the host's real limits (capabilities().storage.maxKeys / maxBytes; built-in tabs get 2000 entries and 16 MB,
     still 256 KB a value): the entries note at 80% of maxKeys, the board-size note at a quarter of maxBytes.
   - "Bring in newer Evani.commons work": a quiet link, shown only when evani.commons.assetStudio() says newer work exists (tooltip: its
     newerWords). The owner's click calls evani.commons.assetStudioBringIn() (it needs that real click), then the board is read again. */
let KEYS_MAX = 500;
async function hostLimits() {
  try {
    const c = await window.evani.capabilities(), s = c && c.storage;
    if (s && +s.maxKeys > 0) { KEYS_MAX = Math.floor(+s.maxKeys); KEYS_WARN = Math.floor(KEYS_MAX * 0.8); }
    if (s && +s.maxBytes > 0) BOARD_WARN_BYTES = Math.floor(+s.maxBytes / 4);
  } catch (e) { /* an older bridge: the fixed limits stay */ }
}
const bringInOn = () => { const E = window.evani; return !!(E && E.commons && typeof E.commons.assetStudio === "function"); };
async function bringInCheck() {
  const a = document.getElementById("bringIn"); if (!a) return;
  if (!bringInOn()) { a.hidden = true; return; }
  let info = null; try { info = await window.evani.commons.assetStudio(); } catch (e) { info = null; }
  a.hidden = !(info && info.newer); a.title = (info && info.newerWords) || "";
}
function hostBoot() {
  hostLimits();
  const a = document.getElementById("bringIn");
  if (a) a.onclick = async ev => {
    ev.preventDefault();
    const E = window.evani; if (!(bringInOn() && typeof E.commons.assetStudioBringIn === "function")) return;
    a.textContent = "Bringing in newer Evani.commons work…";
    try {
      await E.commons.assetStudioBringIn(); // inside the owner's click
      await syncState(); loadPics(); await loadRefStore(); renderCols(); paintAll();
      note("Brought in the newer Evani.commons work.");
    } catch (e) { note("Couldn't bring in the newer Evani.commons work: " + clip((e && e.message) || e, 160)); }
    a.textContent = "Bring in newer Evani.commons work";
    bringInCheck();
  };
  bringInCheck(); setInterval(bringInCheck, 60000);
}
