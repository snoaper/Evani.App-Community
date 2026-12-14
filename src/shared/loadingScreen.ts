// The Evani loading screen Load in Evani.dev shows at once (owner, 2026-11-18: "the evani loader should come up within 1
// second", TOOL-35; Evani.Dev's contract note for-evani-app-2.md section 7). One small page made here, with Evani.Dev's
// standard loader (evani-loader v2, src/shared/evaniLoader.ts: the logo drop-in, the progress bar, the item's name) inline, so
// it needs no file and no network: Evani.App's own server answers it in a few milliseconds, then the item's page takes its
// place. Main-process code reports the stages to it (window.__evaniLoad.stage, which calls the loader's own
// EvaniLoader.stage(name, fraction, label)) and a failure as one plain line (window.__evaniLoad.error), never a separate panel.
// Electron-free (tests/evaniLoadingScreen.test.mjs).

import { EVANI_LOADER_JS } from './evaniLoader'

export const LOADING_PATH = '/__evani/loading'

// The loader's stage names (Evani.Dev's api.md "The page API"), in the order of its bar: preparing 0-10 %, building 10-45 %,
// fetching 45-80 %, starting 80-99 %, then ready. A load reports the ones it goes through.
export const LOAD_STAGES = ['preparing', 'building', 'fetching', 'starting', 'ready'] as const
export type LoadStage = (typeof LOAD_STAGES)[number]

// How far inside its stage's band, 0..1 (the loader maps it onto the one bar); null when unknown.
export const stageWithin = (within?: number): number | null => (typeof within === 'number' && isFinite(within) ? Math.min(1, Math.max(0, within)) : null)

// The title as the page shows it: a line of plain text, never markup.
export const loadTitle = (name: string): string => String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 100) || 'Evani'

// The loader file sets its own title line (var EVANI_BIOME_TITLE = 'Evani';) for a game's name; here the title is the item's,
// set before it, so that line goes.
const TITLE_LINE_RE = /^var EVANI_BIOME_TITLE = '[^'\n]*';[ \t]*$/m
const forScript = (s: string): string => s.replace(TITLE_LINE_RE, '').replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--')

const STYLE = `<style>html,body{margin:0;height:100%;background:#fff4d6;color:#111;font:16px "Segoe UI",system-ui,sans-serif;overflow:hidden}
#evani-load-note{position:fixed;left:0;right:0;bottom:9vh;z-index:2147483647;text-align:center;padding:0 5vw;font-weight:600;font-size:clamp(15px,1.3vw,30px);line-height:1.4;color:#8a1c1c;overflow-wrap:anywhere}</style>`

// The shared head of both pages: cream, the item's title, the loader inline.
function pageHead(name: string): string {
  const title = loadTitle(name)
  const safeTitle = JSON.stringify(title).replace(/</g, '\\u003c')
  const esc = title.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Loading ${esc} · Evani</title>
${STYLE}
<script>var EVANI_BIOME_TITLE=${safeTitle};</script>
<script>${forScript(EVANI_LOADER_JS)}</script></head>
<body><div id="evani-load-note" role="status" aria-live="polite"></div>`
}

// The page's own small script: the bridge from main-process stage calls to the loader. It sends the stage name on as it is.
// 'ready' is the one exception: the item's own page replaces this one a moment later and the loader would fade to a blank page
// first, so the screen stays at the end of its last stage until then.
const BRIDGE_JS = `(function(){
var note=document.getElementById('evani-load-note');
var words={preparing:'Getting ready',building:'Building the game',fetching:'Fetching the Evani library',starting:'Starting'};
var gone=false;
function L(){return window.EvaniLoader&&typeof EvaniLoader.stage==='function'&&!gone?EvaniLoader:null}
window.__evaniLoad={
 stage:function(name,within,line){var l=L();if(!l)return;
  if(name==='ready'){l.stage('starting',0.9,line||'Opening…');return}
  l.stage(name,typeof within==='number'&&isFinite(within)?within:undefined,line||words[name]||undefined)},
 error:function(line){var l=L();if(l)l.stage('starting',0.9,'Couldn’t open it');note.textContent=line||''}
};
document.addEventListener('evani-loader-done',function(){gone=true});
window.__evaniLoad.stage('preparing',0);
})();`

export function loadingScreenHtml(name: string): string {
  return `${pageHead(name)}
<script>${BRIDGE_JS}</script></body></html>`
}

// The same loader as the page of the shared game server (src/main/gameServerCore.ts loaderPage), shown while a live game's
// engine starts: the loader inline (no file, so it also works under COOP/COEP) and a small script that follows the game's
// /__evani/ready answer through the loader's stage call (preparing, then building, then starting) and reloads the address once
// the engine runs, the loader handing over so the game's page does not drop the logo in a second time.
export function gameLoaderHtml(name: string, readyPath: string): string {
  return `${pageHead(name)}
<script>(function(){
var note=document.getElementById('evani-load-note'),t0=Date.now(),L=window.EvaniLoader;
function stage(n,f,w){try{if(L&&L.stage)L.stage(n,f,w)}catch(e){}}
stage('preparing',0);
function look(){fetch(${JSON.stringify(readyPath)},{cache:'no-store'}).then(function(r){return r.json()}).then(function(j){
if(j.state==='running'){stage('starting',0.9,'Opening…');try{L&&L.handoff&&L.handoff()}catch(e){}location.reload();return}
if(j.state==='error'){stage('starting',0.9,'Couldn’t start it');note.textContent='It didn’t start: '+(j.error||'unknown')+'. Reload to try again.';return}
var s=(Date.now()-t0)/1000;stage('building',Math.min(0.95,1-Math.exp(-s/20)),s>4?'Starting the game… '+Math.round(s)+' s':undefined);setTimeout(look,500)}).catch(function(){setTimeout(look,1000)})}
look()})();</script></body></html>`
}
