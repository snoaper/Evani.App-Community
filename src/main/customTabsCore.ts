// Custom tabs, the part that needs no Electron (src/shared/customTabs.ts has the model,
// customTabs.ts the wiring, docs/custom-tabs.md the guide):
//
//   The store    %APPDATA%\Evani.App\custom-tabs\<id>\ scanned, each manifest checked, each
//                tab's files hashed (data\ left out). custom-tabs-state.json (next to it, never
//                inside a tab) keeps each tab's last checked hash and the permissions the user
//                allowed, plus where it came from (source: authored, import, gallery or recheck,
//                with the package sha256, gallery id, version, review level and runtime) so the
//                block list can match it. Nothing is trusted on sight: a folder with no record
//                written by Evani.App (added by hand, or the state file is missing or damaged)
//                is "needs checking" and never served, and files changed anywhere but
//                custom_tab_create / custom_tab_update make it "needs checking" too. The only
//                way back is Check with AI (customTabSharingCore.ts): the folder is exported,
//                reviewed like any install, the user confirms, and acceptRecheck() records the
//                hash only if the folder still matches what was reviewed. An apiVersion this
//                build doesn't serve makes it "needs update". A tab Evani withdrew (the block
//                list, blockedBy) is switched off. Nothing throws: a bad tab is flagged.
//   Serving      Each tab gets its own origin, vibedeck-artifact://t<random>/ (the artifact
//                scheme the Rust shell already registers; artifacts use v<random>), that serves
//                only that tab's folder, never data\, with a strict policy: scripts only from
//                its own files, no network unless the user allowed the manifest's hosts.
//   The bridge   JSON-RPC 2.0 calls from the tab's frame (the window forwards them), each
//                checked here against the manifest, the user's approval and the project's
//                hidden tabs, rate limited and logged. There is no call that approves, registers
//                or patches anything: approve() is only reached from the user's click, and
//                acceptRecheck() only from a reviewed, user-confirmed Check with AI.
//   Updates      noteBuild() at launch: a different build than last time raises the once-per-update
//                "Check your custom tabs" notice. Update and install code never write here
//                (tests/customTabs.test.mjs checks it).

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { atomicRenameSync, rmRetrySync } from './atomicRenameCore'
import { requestTabFolderVersion } from './tabFolderWatchCore'
import { ARTIFACT_SCHEME } from '../shared/artifactViewer'
import {
  BRIDGE_METHODS,
  CUSTOM_TABS_DIR,
  CUSTOM_TABS_STATE_FILE,
  CUSTOM_TAB_API_VERSION,
  CUSTOM_TAB_ID_RE,
  DATA_DIR,
  MANIFEST_FILE,
  MAX_STORAGE_BYTES,
  MAX_STORAGE_KEYS,
  MAX_STORAGE_VALUE_BYTES,
  MAX_TAB_BYTES,
  MAX_TAB_FILES,
  MAX_TAB_FILE_BYTES,
  RPC,
  STORAGE_KEY_RE,
  SUPPORTED_API_MAJORS,
  TAB_CALLABLE_TOOLS,
  apiSupported,
  customTabKey,
  fullToolName,
  needsApproval,
  permissionsKey,
  rpcError,
  rpcResult,
  toolWords,
  validateManifest,
  writablePathProblem,
  type CustomTabManifest,
  type CustomTabView,
  type TabRequest,
  type TabResponse,
  LOADED_METHOD,
  PAINTED_METHOD
} from '../shared/customTabs'
import { RUN_METHOD, agentSurfaceKey, offersAgents } from '../shared/customTabActions'
import { ABILITY_RPC, AGENT_EVENT_METHOD, AGENT_METHODS, isAbilityMethod, type TabAbilities } from '../shared/tabAbilities'
import { COMMONS_HOLD_RPC, HOLD_KEY, holdIsOn, holdNow, holdRefusal, writePcHold } from './commonsHoldCore'
import { OLD_RETIRED_REASON, OLD_RETIRED_RPC, retiredPageCall } from './commonsOldRetiredCore'
import { CHAT_ABILITY, isChatMethod } from '../shared/finishedCards'
import { isTabShown, tabLabel } from '../shared/projectTabs'
import { tabOfTool } from '../shared/tabTools'
import { createTabRate, rateKindOf } from '../shared/tabRate'
import { FILES_FINGERPRINT_TAG, filesFingerprint, fingerprinted, staticTabChecks, type BlockMatch, type StaticFinding } from '../shared/tabGallery'
import { servedFile, servedMime } from './artifactServe'
import { PERMISSIONS_POLICY } from './artifactViewerCore'
import { CLIPBOARD_METHOD, COPY_SAVE_METHODS, SAVE_METHOD, copySaveCall, type CopySaveDeps } from './tabCopySaveCore'
import { BOARD_OWNER_FILE, PROJECT_BOARDS_DIR, createCommonsBoards, ownLoop, projectBoardFolder, staleBoardParts, tabProjectName, type BoardProject } from './commonsBoardsCore'
import { boardState, commonsGlobalFor, isGlobalKey } from './commonsGlobalCore'
import { boardColumns, columnClosed } from '../shared/finishedModels'
import { assetStateFor } from './commonsAssetStateCore'
import { BLOCKS_FILE, createBlocks } from './commonsBlocksCore'
import { BUILTIN_STORAGE_BYTES, BUILTIN_STORAGE_KEYS, BUILTIN_TAB_DATA_DIR, BUILTIN_TAB_IDS, COMMONS_ABILITY, COMMONS_FLOW_METHODS, COMMONS_METHODS, COMMONS_RPC, COMMONS_TAB_ID, isCommonsMethod } from '../shared/commons'
import { TAB_FRAME_SOURCE } from './tabFramesCore'
import { goIsOwnersWord } from '../shared/coreTabGo'
import { ASSET_STUDIO_TAB_ID, IMPORT_MARKER_FILE, createAssetStudioImport, tabReadsSplitBoard } from './commonsImportCore'
import { EMESH_TAB_ID, SERVICE_ABILITY, SERVICE_METHODS, SERVICE_RPC, SERVICE_VERBS, isServiceMethod, verbOfMethod, type ServiceVerb } from '../shared/emeshService'

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

export function customTabsPaths(dataDir: string) {
  return {
    root: path.join(dataDir, CUSTOM_TABS_DIR),
    state: path.join(dataDir, CUSTOM_TABS_STATE_FILE),
    log: path.join(dataDir, 'logs', 'custom-tabs.log')
  }
}

export interface CustomTabsDeps {
  dataDir: string
  now(): number
  // The project a call comes from (null: no such project).
  project(projectId: string): { name: string; path: string; hiddenTabs?: string[] } | null
  theme(): string
  // Run one Evani tool (a short name from TAB_CALLABLE_TOOLS) for a project.
  runTool(projectId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal, context?: { tabId: string; mode: 'tab' | 'action'; gesture?: boolean; pinned?: boolean }): Promise<ToolResult>
  // A tab whose page must be exactly the copy this Evani.App ships for some of its calls (Launch Pad's release Start,
  // ASK-26): each file's SHA-256 (CRLF read as LF) by its path in the tab. null: none. Every file served to a page is
  // checked against it (pinnedNow); a page served anything else is never "pinned" again, and the tab's next open gets a
  // fresh address.
  pinnedFiles?(tabId: string): Readonly<Record<string, string>> | null
  // Something about the tabs changed (the window reads the list again).
  changed?(): void
  // An interrupted reviewed import installation stays inactive, even after Check with AI.
  importBlockReason?(id: string): string | undefined
  // Evani's block list (tabBlocklistCore.ts): a reason when this installed tab was withdrawn.
  blockedBy?(t: BlockMatch): { reason: string } | null
  // A call to one of the tab's abilities (tabAbilitiesCore.ts), after this file's own checks. `gesture`: the
  // window saw a real click on the visible tab just now (never from a hidden copy).
  abilities?(
    ctx: { projectId: string; tabId: string; gesture: boolean; runId?: string; agent?: { who: string; own: boolean; since?: number } },
    tab: { id: string; name: string; hash: string; abilities?: TabAbilities },
    method: string,
    params: Record<string, unknown>
  ): Promise<{ result: unknown } | { error: { code: number; message: string; data?: Record<string, unknown> } }>
  // Copy and Save for the tab's own page (tabCopySaveCore.ts): your clipboard (write only) and a Save window.
  copySave?: CopySaveDeps
  // Evani.App's built-in tabs (resources/builtin-tabs/<id>/, src/shared/commons.ts BUILTIN_TAB_IDS): their folders,
  // the first that has a tab winning. They are the app's own code: trusted without Check with AI, never changed by
  // the custom_tab_* tools; their storage is in the data folder (custom-tabs-data/<id>/).
  builtinRoots?: readonly string[]
  // Signed over-the-air updates of a built-in tab (tabBundlesCore.ts, Bible REPO-19): the folder of the verified bundle it
  // runs instead of its shipped copy (null: the shipped copy), and the ready handshake (its entry page served, its bridge
  // started, window.evani.loaded()). Without it, a built-in tab always runs its shipped copy.
  bundles?: {
    activeFor(tab: string): { id: string; dir: string; version: string } | null
    pageServed(tab: string, id: string | null): void
    pageInitialized(tab: string, id: string | null): void
    pageReady(tab: string, id: string | null): { ok: boolean }
  }
  // The "chat" ability (finishedCards.ts, TOOL-29): finished cards and pins in the orchestrator chat. `gesture`: a real
  // click in the visible tab just now (pin and unpin need it); never from a hidden or background copy.
  chat?(
    ctx: { projectId: string; tabId: string; tabName: string; gesture: boolean },
    method: string,
    params: Record<string, unknown>
  ): Promise<{ result: unknown } | { error: { code: number; message: string; data?: Record<string, unknown> } }>
  // The built-in Evani.commons tab saved its board ("state", after it was written): its stored data, whole (finishedModels.ts:
  // a column that reached its end shows its 3D model in the orchestrator chat). Never throws back into the save.
  boardSaved?(projectId: string, data: Record<string, unknown>): void
  // The "commons" ability of a built-in tab (commonsCore.ts): Evani.commons' reads, downloads and Share card.
  commons?(
    // visible: the tab's own page, shown; session: this load of that page (one per evani/initialize; Load in Evani.dev's grant).
    ctx: { projectId: string; tabId: string; gesture: boolean; hidden: boolean; visible: boolean; session: string; agent?: { who: string; own: boolean; since?: number } },
    method: string,
    params: Record<string, unknown>
  ): Promise<{ result: unknown } | { error: { code: number; message: string; data?: Record<string, unknown> } }>
  // The clean rebuild's flow (src/main/commons/index.ts): state, cmd and the helpers' two proofs. agent: the caller of
  // an agent's action run, as customTabActionsCore.ts recorded it.
  commonsFlow?(
    ctx: { projectId: string; tabId: string; gesture: boolean; hidden: boolean; agent?: { who: string; own: boolean; since?: number } },
    method: string,
    params: Record<string, unknown>
  ): Promise<{ result: unknown } | { error: { code: number; message: string; data?: Record<string, unknown> } }>
  // Which Evani.commons flow runs now (src/shared/commons.ts commonsFlowOf). "new": the old board's page may no longer start,
  // wake, send, claim or save (commonsOldRetiredCore.ts). Unset: "old" (tests, older wiring).
  commonsFlowNow?(): 'old' | 'new'
  // One block state for the account (commonsBlocksCore.ts, docs/as-account-blocks.md): this PC on Evani.Link (id '': no link),
  // the linked PCs a block snapshot goes to and how, and the last sign of life of a project's Evani.commons helpers. Left out:
  // this PC only (no linked PCs), liveness from the tab's own renewals.
  blocksLink?: {
    thisPc(): { id: string; name: string }
    peers(): { pc: string; name: string }[]
    send(pc: string, body: Record<string, unknown>): Promise<boolean>
    onReceive(fn: (from: string, body: unknown) => void): void
  }
  helperAliveAt?(projectId: string, tabId: string): number
  // E.Mesh's service (src/main/emeshServiceCore.ts, TOOL-47): its state, and Start, Stop and Install on the owner's click. Only
  // the built-in E.Mesh tab's shipped copy reaches it (never a signed update, a user tab or an agent's copy); `click`: a real
  // click on that visible page just now, the page exactly as Evani.App ships it (pinnedNow).
  emeshService?(
    ctx: { click: boolean; projectId: string },
    verb: ServiceVerb
  ): Promise<{ result: unknown } | { error: { code: number; message: string; data?: Record<string, unknown> } }>
  // Whether a built-in tab is offered on this PC (E.Mesh: only where its hardware gate passes, TOOL-47). Left out: every one is.
  builtinOffered?(id: string): boolean
}

// Where an installed tab came from (kept in the state file so the block list can match it). The
// package's fingerprints stay after the tab is changed (custom_tab_update), so a later withdrawal of
// that package still switches the changed copy off.
export interface TabSource {
  via: 'authored' | 'import' | 'gallery' | 'recheck'
  sha256?: string // the reviewed package (its ZIP)
  files?: string // filesFingerprint of the reviewed package's files
  origin?: { via: 'import' | 'gallery'; sha256?: string; files?: string } // the package it was first installed from (kept by Check with AI)
  galleryId?: string
  version?: string
  level?: 'pass' | 'warn'
  runtime?: 'not-available' | 'passed'
}

interface TabRecord {
  hash: string // the files as last checked (written by the tools, a reviewed install or Check with AI)
  approved?: string // permissionsKey the user allowed
  at: number
  source?: TabSource & { at: number }
  // Agents' use of its actions and reads (customTabActionsCore.ts): free unless `agentsOff` (when the owner
  // turned it off). `always`: the money-costing actions he said not to confirm again, tied by `key` to the
  // tab's files and its agent list (agentsKeyOf), so any change asks again.
  agents?: { key: string; always: string[]; at: number }
  agentsOff?: number
}

// What an agents approval is tied to: the tab's files and exactly what it offers agents.
export const agentsKeyOf = (hash: string, m: CustomTabManifest): string => crypto.createHash('sha256').update(`${hash}\0${agentSurfaceKey(m)}`).digest('hex')

interface StateFile {
  tabs: Record<string, TabRecord>
  lastBuild?: string
  noticeBuild?: string // the update the notice is for
  noticeSeen?: string
  withdrawnSeen?: string[] // `${id}:${hash}` of withdrawn tabs the user was told about
  agentsFree?: number // when agents became free to use tabs (2026-11-05): tabs turned off before stayed off
}

interface Scanned {
  view: CustomTabView
  dir: string
  manifest?: CustomTabManifest
  hash?: string
  withdrawn?: boolean
  builtin?: true // shipped with Evani.App (deps.builtinRoots)
  bundle?: string // a built-in tab running a signed update (deps.bundles): its folder name, which its page reports back
}

export interface CreateFile {
  path: string
  content?: string
  encoding?: 'utf8' | 'base64'
  // Instead of content: a file in the project (or a folder it may use), copied byte for byte (fileFromSource).
  source?: string
}

// A file a tab is written from, given by its full path instead of its content (pictures in their original quality):
// a plain file (not a link, not a folder), whose real place is inside one of `roots` (the project's folder and the
// folders it may use), of the same type as the path it goes to, within the size cap. Its bytes, or why not.
export function fileFromSource(source: unknown, rel: string, roots: readonly string[]): Buffer {
  if (typeof source !== 'string' || !source.trim()) throw new Error(`"${rel}": source must be the full path of a file in the project`)
  const full = path.resolve(source)
  if (!path.isAbsolute(source)) throw new Error(`"${rel}": source must be a full path, e.g. C:/…/project/img/x.jpg`)
  let real: string
  try {
    const st = fs.lstatSync(full)
    if (st.isSymbolicLink()) throw new Error('link')
    real = fs.realpathSync.native(full)
  } catch (e) {
    throw new Error((e as Error).message === 'link' ? `"${rel}": its source is a link; give the file itself` : `"${rel}": there is no file at its source`)
  }
  const realRoots = roots.flatMap((r) => {
    try {
      return [fs.realpathSync.native(r)]
    } catch {
      return []
    }
  })
  if (!realRoots.some((r) => keyOf(real) === keyOf(r) || inside(r, real))) throw new Error(`"${rel}": its source is outside the project (and the folders it may use), so it wasn’t copied`)
  const st = fs.statSync(real)
  if (!st.isFile()) throw new Error(`"${rel}": its source isn’t a plain file`)
  if (st.size > MAX_TAB_FILE_BYTES) throw new Error(`"${rel}": its source is over ${MAX_TAB_FILE_BYTES / 1024 / 1024} MB`)
  if (servedMime(rel) !== servedMime(real)) throw new Error(`"${rel}": its source is another kind of file (${path.extname(real) || 'no extension'}); keep the same type`)
  return fs.readFileSync(real)
}

const HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-dns-prefetch-control': 'off',
  'cache-control': 'no-store'
}
const ASSET_CSP = "default-src 'none'; sandbox"
const TOOL_TIMEOUT_MS = 90_000
const MAX_TOOL_TEXT = 200_000
const LOG_MAX_BYTES = 1024 * 1024

const caseless = process.platform === 'win32' || process.platform === 'darwin'
const keyOf = (p: string) => (caseless ? p.toLowerCase() : p)
const inside = (base: string, full: string) => {
  const b = keyOf(path.resolve(base))
  const f = keyOf(path.resolve(full))
  return f.startsWith(b.endsWith(path.sep) ? b : b + path.sep)
}

// The policy for a tab's page: scripts only from its own files, styles and pictures from its own
// files (inline styles allowed), no frames, workers, forms or plugins, network only to the hosts
// the user allowed (https), and the frame stays sandboxed even if opened on its own.
// frames: the frame sources a built-in tab may show (Evani.commons's scene view, tabFramesCore.ts); none for every other tab.
export function customTabCsp(origin: string, network: readonly string[], frames: readonly string[] = []): string {
  if (!/^vibedeck-artifact:\/\/t[0-9a-f]{24}$/.test(origin)) throw new Error('not a custom tab origin')
  const connect = network.length ? network.map((h) => `https://${h}`).join(' ') : "'none'"
  return [
    "default-src 'none'",
    `script-src ${origin}`,
    `style-src ${origin} 'unsafe-inline'`,
    `img-src ${origin} data: blob:`,
    `font-src ${origin} data:`,
    `media-src ${origin} data: blob:`,
    `connect-src ${connect}`,
    frames.length ? `frame-src ${frames.join(' ')}` : "frame-src 'none'",
    frames.length ? `child-src ${frames.join(' ')}` : "child-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "manifest-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    'sandbox allow-scripts'
  ].join('; ')
}

// A tab's page may write the clipboard (its own Copy button: TOOL-26), never read it; everything else stays off.
export const TAB_PERMISSIONS_POLICY = PERMISSIONS_POLICY.replace('clipboard-write=()', 'clipboard-write=(self)')

export const BRIDGE_PATH = '/_evani/bridge-v1.js'

// window.evani: the tab's side of the bridge (served from the tab's own origin, first in <head>).
// It only posts JSON-RPC requests to the window that holds the frame and reads answers from it.
// `bundle`: a built-in tab running a signed update (tabBundlesCore.ts): its folder name, sent back by evani/initialize and
// evani.loaded() so the ready handshake knows which copy loaded.
export function bridgeScript(bundle: string | null = null): string {
  if (bundle !== null && !/^[0-9.]+-[0-9a-f]{12}$/.test(bundle)) throw new Error('not a bundle id')
  return `(function(){'use strict';
var P=window.parent,n=0,pending={},handlers={},offered={action:{},read:{}},waiting=[],B=${bundle === null ? 'null' : `'${bundle}'`};
['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','RTCSessionDescription','RTCIceCandidate','RTCRtpSender','RTCRtpReceiver'].forEach(function(k){try{Object.defineProperty(window,k,{value:undefined,configurable:false,writable:false})}catch(e){}});
function fail(c,m,d){var e=new Error(m);e.code=c;if(d!==undefined)e.data=d;return e}
var U=typeof URL!=='undefined'?URL:null,mkURL=U&&U.createObjectURL,rmURL=U&&U.revokeObjectURL,blobs={};
if(mkURL&&rmURL){U.createObjectURL=function(b){var u=mkURL.call(U,b);if(typeof Blob!=='undefined'&&b instanceof Blob)blobs[u]=b;return u};
U.revokeObjectURL=function(u){var b=blobs[u];if(b)setTimeout(function(){if(blobs[u]===b)delete blobs[u]},30000);return rmURL.call(U,u)}}
function blobOf(s){var i=s.indexOf(','),h=s.slice(5,i),d=s.slice(i+1),bin=/;base64/i.test(h)?atob(d):decodeURIComponent(d),a=new Uint8Array(bin.length);for(var k=0;k<bin.length;k++)a[k]=bin.charCodeAt(k)&255;return new Blob([a],{type:h.split(';')[0]||'application/octet-stream'})}
function asBlob(x){if(typeof Blob!=='undefined'&&x instanceof Blob)return Promise.resolve(x);if(x&&typeof x==='object'&&typeof x.src==='string')x=x.currentSrc||x.src;if(typeof x==='string'){if(blobs[x])return Promise.resolve(blobs[x]);if(x.indexOf('data:')===0)return Promise.resolve(blobOf(x))}return Promise.reject(fail(${RPC.invalidParams},'Give a Blob, a data: URL, a blob: URL this page made, or an <img> showing one'))}
function dataUrlOf(b){return new Promise(function(res,rej){var r=new FileReader();r.onload=function(){res(String(r.result))};r.onerror=function(){rej(fail(${RPC.invalidParams},'That could not be read'))};r.readAsDataURL(b)})}
function pngOf(b){if(b.type==='image/png'||b.type==='image/jpeg')return Promise.resolve(b);return new Promise(function(res,rej){var u=mkURL.call(U,b),im=new Image();im.onload=function(){try{var c=document.createElement('canvas');c.width=im.naturalWidth||1;c.height=im.naturalHeight||1;c.getContext('2d').drawImage(im,0,0);c.toBlob(function(o){rmURL.call(U,u);if(o)res(o);else rej(fail(${RPC.invalidParams},'That picture could not be copied'))},'image/png')}catch(x){rmURL.call(U,u);rej(x)}};im.onerror=function(){rmURL.call(U,u);rej(fail(${RPC.invalidParams},'That picture could not be read'))};im.src=u})}
function copyImage(x){return asBlob(x).then(pngOf).then(dataUrlOf).then(function(d){return request('${CLIPBOARD_METHOD}',{image:d})})}
function copyText(t){return request('${CLIPBOARD_METHOD}',{text:String(t==null?'':t)})}
function saveIt(o){o=o||{};var name=o.name==null?'':String(o.name),x=o.data;if(typeof x==='string'&&x.indexOf('data:')!==0&&!blobs[x])return request('${SAVE_METHOD}',{name:name,data:x,mime:o.mime?String(o.mime):'text/plain'});return asBlob(x).then(dataUrlOf).then(function(d){return request('${SAVE_METHOD}',{name:name,data:d})})}
function hostWrite(items){var it=items&&items[0];if(!it||!it.types)return Promise.reject(fail(${RPC.invalidParams},'Nothing to copy'));var img=null,txt=null;for(var i=0;i<it.types.length;i++){var ty=it.types[i];if(!img&&ty.indexOf('image/')===0)img=ty;if(ty==='text/plain')txt=ty}
if(img)return Promise.resolve(it.getType(img)).then(copyImage).then(function(){});if(txt)return Promise.resolve(it.getType(txt)).then(function(b){return typeof b==='string'?b:b.text()}).then(copyText).then(function(){});return Promise.reject(fail(${RPC.invalidParams},'Only pictures and text can be copied'))}
function noRead(){var e=new Error('Tabs can’t read the clipboard');e.name='NotAllowedError';return Promise.reject(e)}
if(typeof navigator!=='undefined')try{if(typeof window.ClipboardItem!=='function'){var CI=function(o){this._o=o||{};this.types=Object.keys(this._o)};CI.prototype.getType=function(t){return Promise.resolve(this._o[t])};window.ClipboardItem=CI}
var hostClip={writeText:function(t){return copyText(t).then(function(){})},write:hostWrite,readText:noRead,read:noRead};
if(navigator.clipboard){Object.keys(hostClip).forEach(function(k){Object.defineProperty(navigator.clipboard,k,{value:hostClip[k],configurable:false,writable:false})})}else{Object.defineProperty(navigator,'clipboard',{value:Object.freeze(hostClip),configurable:false})}}catch(e){}
function downloadOf(a){var h=a&&a.href;if(!h||!a.hasAttribute('download')||!/^(blob:|data:)/.test(h))return false;saveIt({name:a.getAttribute('download')||'',data:blobs[h]||h}).catch(function(x){console.warn('Evani.App could not save it:',x&&x.message||x)});return true}
if(typeof HTMLAnchorElement!=='undefined'){var aClick=HTMLAnchorElement.prototype.click;HTMLAnchorElement.prototype.click=function(){if(downloadOf(this))return;return aClick.call(this)}}
addEventListener('click',function(e){var t=e.target,a=t&&t.closest?t.closest('a[download]'):null;if(a&&downloadOf(a))e.preventDefault()},true);
function request(method,params,waits){return new Promise(function(res,rej){var id='e'+(++n);pending[id]={res:res,rej:rej};
if(!waits)setTimeout(function(){if(pending[id]){delete pending[id];rej(fail(${RPC.internal},'Evani.App did not answer'))}},${TOOL_TIMEOUT_MS + 30_000});
try{P.postMessage({jsonrpc:'2.0',id:id,method:String(method),params:params||{}},'*')}catch(e){delete pending[id];rej(fail(${RPC.internal},'Could not reach Evani.App'))}})}
function answer(id,r){try{P.postMessage(r.error?{jsonrpc:'2.0',id:id,error:r.error}:{jsonrpc:'2.0',id:id,result:r.result},'*')}catch(x){try{P.postMessage({jsonrpc:'2.0',id:id,error:{code:${RPC.toolFailed},message:'Its answer could not be sent: '+String(x&&x.message||x).slice(0,200)}},'*')}catch(y){}}}
function runIt(id,type,name,args,by){var fn=offered[type][name];if(!fn){answer(id,{error:{code:${RPC.methodNotFound},message:'This tab has no '+type+' called "'+name+'" (evani.handle'+(type==='read'?'Read':'Action')+')'}});return}
var cx=Object.freeze({by:by==='owner'?'owner':'agent'});Promise.resolve().then(function(){return fn(args,cx)}).then(function(v){answer(id,{result:{value:v===undefined?null:v}})},function(x){answer(id,{error:{code:${RPC.toolFailed},message:String(x&&x.message||x).slice(0,500)}})})}
function offer(type,name,fn){if(typeof fn!=='function')throw new TypeError('evani.handle'+(type==='read'?'Read':'Action')+' needs a function');name=String(name);offered[type][name]=fn;
waiting.slice().forEach(function(w){if(w.type===type&&w.name===name){waiting.splice(waiting.indexOf(w),1);clearTimeout(w.timer);runIt(w.id,type,name,w.args,w.by)}});
return function(){if(offered[type][name]===fn)delete offered[type][name]}}
addEventListener('message',function(e){if(e.source!==P)return;var m=e.data;if(!m||m.jsonrpc!=='2.0')return;
if(m.id!=null&&pending[m.id]){var p=pending[m.id];delete pending[m.id];if(m.error)p.rej(fail(m.error.code,m.error.message,m.error.data));else p.res(m.result);return}
if(m.method==='${RUN_METHOD}'&&m.id!=null){var q=m.params||{},type=q.type==='read'?'read':'action',name=String(q.name||''),args=q.arguments&&typeof q.arguments==='object'?q.arguments:{},by=q.by==='owner'?'owner':'agent';
if(offered[type][name]){runIt(m.id,type,name,args,by);return}var w={id:m.id,type:type,name:name,args:args,by:by};w.timer=setTimeout(function(){var i=waiting.indexOf(w);if(i>=0){waiting.splice(i,1);runIt(w.id,type,name,args,by)}},10000);waiting.push(w);return}
var ev=m.method==='evani/visibility'?'visibility':m.method==='evani/theme'?'theme':m.method==='evani/changed'?'changed':m.method==='${AGENT_EVENT_METHOD}'?(m.params&&m.params.channel==='commons'?'commons':m.params&&m.params.channel==='chat'?'chat':'agent'):'';if(ev){(handlers[ev]||[]).slice().forEach(function(f){try{f(m.params||{})}catch(x){}})}});
(function(){var sent=0;function painted(){if(sent)return;sent=1;try{P.postMessage({jsonrpc:'2.0',method:'${PAINTED_METHOD}'},'*')}catch(e){}}
try{new PerformanceObserver(function(l){if(l.getEntriesByName('first-contentful-paint').length)painted()}).observe({type:'paint',buffered:true})}catch(e){}
addEventListener('load',function(){painted()})})();
var api=Object.freeze({version:${CUSTOM_TAB_API_VERSION}});
var ready=request('evani/initialize',B?{apiVersion:${CUSTOM_TAB_API_VERSION},bundle:B}:{apiVersion:${CUSTOM_TAB_API_VERSION}});ready.catch(function(){});
window.evani=Object.freeze({api:api,ready:ready,request:request,
loaded:function(){return request('${LOADED_METHOD}',B?{bundle:B}:{})},
capabilities:function(){return request('evani/capabilities')},
listTools:function(){return request('tools/list').then(function(r){return r.tools})},
callTool:function(name,args){return request('tools/call',{name:String(name),arguments:args||{}})},
env:function(){return request('evani/env')},
handleAction:function(name,fn){return offer('action',name,fn)},
handleRead:function(name,fn){return offer('read',name,fn)},
abilities:function(){return request('evani/abilities')},
notify:function(o){o=o||{};return request('evani/notify',{id:String(o.id==null?'':o.id),text:String(o.text==null?'':o.text)})},
agents:Object.freeze({start:function(spec){return request('evani/agents/start',spec||{},true)},
status:function(id){return request('evani/agents/status',{agentId:String(id)})},
list:function(){return request('evani/agents/list')},
send:function(id,text){return request('evani/agents/send',{agentId:String(id),text:String(text==null?'':text)},true)},
stop:function(id){return request('evani/agents/stop',{agentId:String(id)})}}),
files:Object.freeze({read:function(p,as,part){if(as&&typeof as==='object'){part=as;as=null}var q={path:String(p)};if(as)q.as=String(as);if(part&&typeof part==='object'){if(part.offset!=null)q.offset=part.offset;if(part.length!=null)q.length=part.length;if(part.version!=null)q.version=String(part.version)}return request('evani/files/read',q)},
list:function(p){return request('evani/files/list',p==null?{}:{path:String(p)})},
copy:function(from,to){return request('evani/files/copy',{from:String(from),to:String(to)})},
save:saveIt}),
clipboard:Object.freeze({write:function(o){if(typeof o==='string'||(o&&o.text!=null))return copyText(typeof o==='string'?o:o.text);return copyImage(o&&o.image!==undefined?o.image:o)},writeText:copyText}),
images:Object.freeze({generate:function(o){return request('evani/images/generate',o||{},true)},style:function(k){return request('evani/images/style',{style:String(k==null?'':k)})}}),
accounts:Object.freeze({list:function(){return request('evani/accounts/list')}}),
run:Object.freeze({start:function(o){return request('evani/run/start',o||{})},end:function(){return request('evani/run/end')}}),
threads:Object.freeze({open:function(id){return request('evani/threads/open',{agentId:String(id)})}}),
chat:Object.freeze({finished:function(p){return request('evani/chat/finished',p||{})},pin:function(o){o=o||{};if(o.block!=null&&o.column==null){var r={block:String(o.block)};Object.keys(o).forEach(function(k){if(/^(name|kind|category)$/.test(k)&&o[k]!=null)r[k]=String(o[k])});return request('evani/chat/pin',r)}var q={column:o.column};if(o.title!=null)q.title=String(o.title);['item','style','category','threadKey','author','reviewer'].forEach(function(k){if(o[k]!=null)q[k]=String(o[k])});return request('evani/chat/pin',q)},unpin:function(o){o=o||{};return request('evani/chat/unpin',o.block!=null&&o.column==null?{block:String(o.block)}:{column:o.column})},pins:function(){return request('evani/chat/pins')},target:function(){return request('evani/chat/target')}}),
service:Object.freeze({status:function(){return request('evani/service/status')},start:function(){return request('evani/service/start')},stop:function(){return request('evani/service/stop')},install:function(){return request('evani/service/install')}}),
commons:Object.freeze({status:function(){return request('evani/commons/status')},list:function(o){return request('evani/commons/list',o||{})},item:function(o){return request('evani/commons/item',o||{})},published:function(o){return request('evani/commons/published',o||{})},download:function(o){return request('evani/commons/download',o||{})},share:function(o){return request('evani/commons/share',o||{})},submissions:function(){return request('evani/commons/submissions')},assetStudio:function(){return request('evani/commons/asset-studio')},assetStudioBringIn:function(){return request('evani/commons/asset-studio/bring-in')},autoShare:function(o){return request('evani/commons/auto-share',o||{})},sendCheck:function(o){return request('evani/commons/send-check',o||{})},autoShareSetting:function(o){return request('evani/commons/auto-share/setting',o||{})},reportError:function(o){return request('evani/commons/report-error',o||{})},mine:function(){return request('evani/commons/mine')},mineAdd:function(o){return request('evani/commons/mine/add',o||{})},mineUse:function(o){return request('evani/commons/mine/use',o||{})},register:function(o){return request('evani/commons/register',o||{})},registerNotNow:function(o){return request('evani/commons/register/not-now',o||{})},mineReplace:function(o){return request('evani/commons/mine/replace',o||{})},minePicture:function(o){return request('evani/commons/mine/picture',o||{})},mineRemove:function(o){return request('evani/commons/mine/remove',o||{})},mineDraft:function(o){return request('evani/commons/mine/draft',o||{})},scenes:function(){return request('evani/commons/scenes')},sceneAdd:function(o){return request('evani/commons/scenes/add',o||{})},sceneExtend:function(o){return request('evani/commons/scenes/extend',o||{})},sceneBuildOn:function(o){return request('evani/commons/scenes/build-on',o||{})},sceneOpen:function(o){return request('evani/commons/scenes/open',o||{})},sceneChat:function(o){return request('evani/commons/scenes/chat',o||{})},sceneRename:function(o){return request('evani/commons/scenes/rename',o||{})},sceneShow:function(o){return request('evani/commons/scenes/show',o||{})},sceneReply:function(o){return request('evani/commons/scenes/reply',o||{})},sceneWork:function(o){return request('evani/commons/scenes/work',o||{})},sceneEdit:function(o){return request('evani/commons/scenes/edit',o||{})},scenePicture:function(o){return request('evani/commons/scenes/picture',o||{})},sceneStyles:function(){return request('evani/commons/scenes/styles')},styleAdd:function(o){return request('evani/commons/styles/add',o||{})},sceneModels:function(o){return request('evani/commons/scenes/models',o||{})},sceneModel:function(o){return request('evani/commons/scenes/model',o||{})},assets:function(o){return request('evani/commons/assets',o||{})},assetPicture:function(o){return request('evani/commons/asset-picture',o||{})},assetStates:function(o){return request('evani/commons/asset-states',o||{})},treeState:function(o){return request('evani/commons/tree-state',o||{})},blockClaim:function(o){return request('evani/commons/block-claim',o||{})},blockRenew:function(o){return request('evani/commons/block-renew',o||{})},blockAdopt:function(o){return request('evani/commons/block-adopt',o||{})},blockCheck:function(o){return request('evani/commons/block-check',o||{})},state:function(o){return request('evani/commons/state',o||{})},file:function(o){return request('evani/commons/file',o||{})},cmd:function(o){return request('evani/commons/cmd',o||{})},roundBuilt:function(o){return request('evani/commons/round-built',o||{})},roundReviewed:function(o){return request('evani/commons/round-reviewed',o||{})},catalogue:function(o){return request('evani/commons/catalogue',o||{})},updatePrompt:function(o){return request('evani/commons/update-prompt',o||{})},rollback:function(o){return request('evani/commons/rollback',o||{})},loadInDev:function(o){return request('evani/commons/load-in-dev',o||{},true)},loadInDevAfter:function(o){return request('evani/commons/load-in-dev/after',o||{})}}),
storage:Object.freeze({get:function(k){return request('evani/storage/get',{key:k}).then(function(r){return r.value})},
set:function(k,v){return request('evani/storage/set',{key:k,value:v===undefined?null:v}).then(function(){})},
keys:function(){return request('evani/storage/keys').then(function(r){return r.keys})}}),
on:function(ev,fn){if(typeof fn!=='function')return function(){};(handlers[ev]=handlers[ev]||[]).push(fn);return function(){var l=handlers[ev]||[],i=l.indexOf(fn);if(i>=0)l.splice(i,1)}}});
})();`
}

// The page with the bridge first in <head> (as the artifact viewer does it).
export function withBridge(html: string): string {
  const tag = `<script src="${BRIDGE_PATH}"></script>`
  for (const re of [/<head\b[^>]*>/i, /<html\b[^>]*>/i, /<!doctype[^>]*>/i]) {
    const m = re.exec(html)
    if (m) return html.slice(0, m.index + m[0].length) + tag + html.slice(m.index + m[0].length)
  }
  return tag + html
}

// ---- Hashing a tab's files ----

interface FolderHash {
  hash: string
  files: number
  bytes: number
  fingerprint: string // filesFingerprint (platform/protocol/tabGallery.ts): the files without tab.json, as the block list names them
}

// sha256 over every file (path and bytes) in the tab's folder except data\. Links are refused
// (a tab is plain files), and so is a folder over the limits. The walk's order (names sorted by code
// units, depth first) is the fingerprint's path order, so both hashes are made in one read.
//
// Remembered while every file is unchanged (PC freezes, 2026-11-18): the same names, sizes, modified and changed times and
// file ids as when it was hashed (as fileDigestCacheCore.ts). A tab's abilities are read again from disk on window calls
// (finishedCards.ts chatTabs, once per tab), and each read hashed every file of every tab again on the main process: a
// 10.4 s stall-stack in hashTabFolder on 15 Nov. The folder is still walked each time. Only list reads with a
// live Windows watch can reuse nested file stats. Even then, refresh those stats periodically. A remembered
// hash is taken in full again after FOLDER_REHASH_MS whatever the files say.
const FOLDER_REHASH_MS = 10 * 60_000
const LIST_STATS_MS = 5_000
const FOLDER_HASHES_MAX = 500
type ListedFile = { rel: string; full: string; size: number; sig: string; mtimeMs: number; ctimeMs: number }
interface FolderListing {
  version: string
  files: ListedFile[]
  at: number
}
const folderHashes = new Map<string, { sig: string; at: number; hash: FolderHash; listing?: FolderListing }>()
export function hashTabFolder(dir: string, now = Date.now()): FolderHash {
  return folderDigest(dir, now, null)
}

function folderDigest(dir: string, now: number, version: string | null): FolderHash {
  const kept = folderHashes.get(dir)
  // Still enumerate every directory, including on the warm path. A lost watch, a change
  // anywhere under the root or a periodic refresh means a new set of file stats.
  const prior = kept?.listing
  const reuse = kept && prior && prior.version === version && now >= prior.at && now - prior.at < LIST_STATS_MS && now - kept.at < FOLDER_REHASH_MS
  const { list, bytes, shareable } = listTabFolder(dir, reuse ? prior.files : undefined)
  const sig = list.map((f) => `${f.rel}\0${f.sig}`).join('\n')
  const listing = version && shareable && list.some((f) => f.rel.includes('/')) ? { version, files: list, at: reuse ? prior.at : now } : undefined
  if (kept && kept.sig === sig) {
    kept.listing = listing
    // Due for its full re-hash: done in the background, never on the caller's time (25 Nov 2026: a 13 s stall-stack in
    // hashTabFolder under an agent's custom_tab_call at 18:32Z, which made that call's hidden copy start too late and time
    // out). Until it ends the remembered hash stands, as it did for the ten minutes before; a file found changed behind
    // its unchanged metadata drops the remembered hash, so the next read hashes the folder in full again.
    if (now - kept.at >= FOLDER_REHASH_MS) recheckLater(dir, list, kept)
    return { ...kept.hash }
  }
  const hash = hashListed(list, bytes)
  folderHashes.delete(dir)
  folderHashes.set(dir, { sig, at: now, hash, listing })
  if (folderHashes.size > FOLDER_HASHES_MAX) folderHashes.delete(folderHashes.keys().next().value!)
  return { ...hash }
}
const rehashing = new Set<string>()
function recheckLater(dir: string, list: { rel: string; full: string; size: number }[], kept: { sig: string; at: number; hash: FolderHash }): void {
  if (rehashing.has(dir)) return
  rehashing.add(dir)
  void hashListedLater(list)
    .then(
      (hash) => {
        if (folderHashes.get(dir) !== kept) return
        if (hash === kept.hash.hash) kept.at = Date.now()
        else folderHashes.delete(dir)
      },
      () => {
        if (folderHashes.get(dir) === kept) folderHashes.delete(dir)
      }
    )
    .finally(() => rehashing.delete(dir))
}
// hashListed's folder hash, read a file at a time off the main thread's clock (fs.promises).
async function hashListedLater(list: { rel: string; full: string; size: number }[]): Promise<string> {
  const h = crypto.createHash('sha256')
  for (const f of list) {
    const body = await fs.promises.readFile(f.full)
    h.update(`${f.rel}\0${f.size}\0`)
    h.update(body)
    h.update('\0')
  }
  return h.digest('hex')
}
export const tabHashRecheckForTests = { pending: (): number => rehashing.size }
function hashListed(list: { rel: string; full: string; size: number }[], bytes: number): FolderHash {
  const h = crypto.createHash('sha256')
  const fp = crypto.createHash('sha256').update(FILES_FINGERPRINT_TAG)
  for (const f of list) {
    const body = fs.readFileSync(f.full)
    h.update(`${f.rel}\0${f.size}\0`)
    h.update(body)
    h.update('\0')
    if (fingerprinted(f.rel)) fp.update(`${f.rel}\0${body.length}\0`).update(body).update('\0')
  }
  return { hash: h.digest('hex'), files: list.length, bytes, fingerprint: fp.digest('hex') }
}

// Every file in the tab's folder except data\, sorted by name; links and a folder over the limits are refused.
function listTabFolder(dir: string, prior?: ListedFile[]) {
  const list: ListedFile[] = []
  let shareable = true
  let bytes = 0
  const walk = (abs: string, rel: string) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (!rel && e.name.toLowerCase() === DATA_DIR) continue
      // Top-level files (including the manifest), directories and links are always
      // checked directly. A hard link can change through a path outside the watch.
      const old = prior?.[list.length]
      if (rel && old?.rel === r && e.isFile() && !e.isSymbolicLink()) {
        list.push(old)
        bytes += old.size
        if (bytes > MAX_TAB_BYTES) throw new Error(`its files are over ${MAX_TAB_BYTES / 1024 / 1024} MB together`)
        continue
      }
      const full = path.join(abs, e.name)
      const st = fs.lstatSync(full)
      if (st.isSymbolicLink()) throw new Error(`"${r}" is a link to somewhere else; a tab can only hold plain files`)
      if (st.isDirectory()) walk(full, r)
      else if (st.isFile()) {
        if (st.nlink !== 1) shareable = false
        if (st.size > MAX_TAB_FILE_BYTES) throw new Error(`"${r}" is over ${MAX_TAB_FILE_BYTES / 1024 / 1024} MB`)
        bytes += st.size
        list.push({ rel: r, full, size: st.size, sig: `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs })
        if (list.length > MAX_TAB_FILES) throw new Error(`it has more than ${MAX_TAB_FILES} files`)
        if (bytes > MAX_TAB_BYTES) throw new Error(`its files are over ${MAX_TAB_BYTES / 1024 / 1024} MB together`)
      }
    }
  }
  walk(dir, '')
  return { list, bytes, shareable }
}

const plain = (e: unknown) => String((e as Error)?.message ?? e)

// custom_tab_create / custom_tab_update are AUTHORING, not install: the files an AI writes get the same
// static pattern checks an install starts with (staticTabChecks, platform/protocol/tabGallery.ts). A
// BLOCK finding refuses the change before anything is written; warnings come back as notes to fix.
// (Installing someone else's tab is the reviewed route: customTabSharingCore.ts.)
const findingLine = (f: StaticFinding) => `${f.path}${f.line ? `:${f.line}` : ''}: ${f.why}${f.quote ? ` (“${f.quote.slice(0, 120)}”)` : ''}`
export function authoringChecks(files: readonly { rel: string; body: Buffer }[], m: CustomTabManifest): string[] {
  const found = staticTabChecks([...files.map((f) => ({ path: f.rel, body: f.body })), { path: MANIFEST_FILE, body: Buffer.from(JSON.stringify(m, null, 2)) }], { permissions: m.permissions })
  const blocks = found.filter((f) => f.severity === 'block')
  if (blocks.length) throw new Error(`the safety pattern checks refused it, so nothing was written: ${blocks.slice(0, 6).map(findingLine).join('; ')}`)
  return found.filter((f) => f.severity === 'warn').slice(0, 12).map(findingLine)
}

// What the tools say for a built-in tab (resources/builtin-tabs): it ships with the app.
/** A tab file's pin (deps.pinnedFiles): the SHA-256 of its text with CRLF read as LF, so a checkout's line endings don't count. */
export const pinnedFileHash = (raw: Buffer | string): string => crypto.createHash('sha256').update((typeof raw === 'string' ? raw : raw.toString('utf8')).replace(/\r\n/g, '\n'), 'utf8').digest('hex')

/** Every file of a tab folder by its path, each pinned (pinnedFileHash): a built-in tab whose calls need its page to be exactly
 * the shipped copy (E.Mesh's Start, Stop and Install). Throws as hashTabFolder does (links, sizes). */
export function folderPins(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const f of listTabFolder(dir).list) out[f.rel] = pinnedFileHash(fs.readFileSync(f.full))
  return out
}

// Each file's pin by its full path and its size, times and inode (listTabFolder's sig): a file that changes on disk is read again.
// Kept only for a file last written well before it was read (the "racy" rule git uses for its index): a file system stamps
// times from a coarse clock (on this PC 9 in 10 rewrites a moment apart kept the very same times, 9 Dec 2026), so a
// same-size edit just after a check would keep the sig, and its cached pin would hide the edit. A file written within
// RACY_MS of the read is hashed again on every check until it is older.
const RACY_MS = 2_000 // FAT's 2 s timestamps; NTFS's clock tick is up to 16 ms
const folderPinSeen = new Map<string, { sig: string; pin: string }>()
/** Whether a tab folder on disk holds exactly these pinned files (no file more, none fewer, each the pinned text) right now.
 * Unreadable, a link, over the limits: false. A built-in tab whose calls need its build-time pins (E.Mesh's service, TOOL-47). */
export function folderMatchesPins(dir: string, pins: Readonly<Record<string, string>>): boolean {
  try {
    const { list } = listTabFolder(dir)
    const want = Object.keys(pins)
    if (list.length !== want.length) return false
    for (const f of list) {
      if (!Object.prototype.hasOwnProperty.call(pins, f.rel)) return false
      const seen = folderPinSeen.get(f.full)
      let pin: string
      if (seen && seen.sig === f.sig) pin = seen.pin
      else {
        const readAt = Date.now()
        pin = pinnedFileHash(fs.readFileSync(f.full))
        if (f.mtimeMs < readAt - RACY_MS && f.ctimeMs < readAt - RACY_MS) folderPinSeen.set(f.full, { sig: f.sig, pin })
        else folderPinSeen.delete(f.full)
      }
      if (pin !== pins[f.rel]) return false
    }
    return true
  } catch {
    return false
  }
}

export const BUILTIN_WORDS = 'That tab is built into Evani.App: its files ship with the app and can’t be changed or removed here. Hide it in a project with Customize tabs instead.'

export function createCustomTabs(deps: CustomTabsDeps) {
  const paths = customTabsPaths(deps.dataDir)
  let cache: Scanned[] | null = null
  let scannedState: StateFile | undefined
  const hosts = new Map<string, string>() // host -> tab id
  const hostOf = new Map<string, string>() // tab id -> host
  const rate = createTabRate(() => deps.now()) // recent calls per tab, project and copy (src/shared/tabRate.ts)
  // The current load of each tab's own page ("project\ntab" → its number), counted by evani/initialize: memory only.
  const pageSessions = new Map<string, number>()
  let pageSessionCount = 0

  // ---- The state file ----

  function readState(): StateFile {
    try {
      const raw = JSON.parse(fs.readFileSync(paths.state, 'utf8'))
      if (raw && typeof raw === 'object' && raw.tabs && typeof raw.tabs === 'object') return raw.agentsFree ? (raw as StateFile) : keepTurnedOff(raw as StateFile)
    } catch {
      // missing or damaged: start again (every tab needs Check with AI again; approvals asked again)
    }
    return { tabs: {} }
  }
  // Once, when agents became free to use tabs (TOOL-09): a tab whose agents the owner had turned off ("Stop agents
  // using this tab", logged as agents-revoked with no later agents-approved) stays off. Others are free.
  function keepTurnedOff(s: StateFile): StateFile {
    const last = new Map<string, { event: string; at: number }>()
    for (const file of [`${paths.log}.old`, paths.log]) {
      let lines: string[] = []
      try {
        lines = fs.readFileSync(file, 'utf8').split('\n')
      } catch {
        continue
      }
      for (const line of lines) {
        if (!line.includes('"agents-')) continue
        try {
          const e = JSON.parse(line) as { tab?: unknown; event?: unknown; at?: unknown }
          if (typeof e.tab === 'string' && (e.event === 'agents-revoked' || e.event === 'agents-approved')) last.set(e.tab, { event: e.event, at: Date.parse(String(e.at)) || deps.now() })
        } catch {
          // a damaged line: skipped
        }
      }
    }
    for (const [id, e] of last) if (e.event === 'agents-revoked' && s.tabs[id] && !s.tabs[id].agents) s.tabs[id].agentsOff = e.at
    s.agentsFree = deps.now()
    try {
      writeState(s)
    } catch {
      // asked again next time
    }
    return s
  }
  function writeState(s: StateFile): void {
    fs.mkdirSync(path.dirname(paths.state), { recursive: true })
    const tmp = `${paths.state}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2))
    atomicRenameSync(tmp, paths.state)
    scannedState = undefined
  }

  function log(entry: Record<string, unknown>): void {
    try {
      fs.mkdirSync(path.dirname(paths.log), { recursive: true })
      try {
        if (fs.statSync(paths.log).size > LOG_MAX_BYTES) atomicRenameSync(paths.log, `${paths.log}.old`)
      } catch {
        // no log yet
      }
      fs.appendFileSync(paths.log, JSON.stringify({ at: new Date(deps.now()).toISOString(), ...entry }) + '\n')
    } catch {
      // the log is best effort
    }
  }

  // ---- Scanning ----

  const tabDir = (id: string) => path.join(paths.root, id)

  function broken(id: string, dir: string, reason: string, m?: Partial<CustomTabManifest>): Scanned {
    return {
      dir,
      view: {
        id,
        key: customTabKey(id),
        name: m?.name || id,
        ...(m?.version ? { version: m.version } : {}),
        ...(typeof m?.apiVersion === 'number' ? { apiVersion: m.apiVersion } : {}),
        state: 'broken',
        reason,
        approval: 'none',
        asks: { tools: [], network: [] }
      }
    }
  }

  function readManifest(dir: string, builtin = false): { ok: true; manifest: CustomTabManifest } | { ok: false; reason: string; raw?: Partial<CustomTabManifest> } {
    let text: string
    try {
      const file = path.join(dir, MANIFEST_FILE)
      if (fs.lstatSync(file).isSymbolicLink()) return { ok: false, reason: 'Its tab.json is a link; it must be a plain file.' }
      text = fs.readFileSync(file, 'utf8')
    } catch {
      return { ok: false, reason: 'It has no tab.json (its manifest).' }
    }
    let raw: unknown
    try {
      raw = JSON.parse(text.replace(/^﻿/, ''))
    } catch {
      return { ok: false, reason: 'Its tab.json isn’t valid JSON.' }
    }
    const check = validateManifest(raw, { builtin })
    if (!check.ok) return { ok: false, reason: `Its tab.json has problems: ${check.errors.slice(0, 4).join('; ')}.`, raw: raw as Partial<CustomTabManifest> }
    return check
  }

  // A built-in tab: the app's own files, so no record is needed and nothing outside the app can change it. Its
  // permissions count as allowed (they ship with the app); agents' use of it is still the owner's switch.
  function scanBuiltin(root: string, id: string, state: StateFile, names: Set<string>): Scanned {
    // A signed update it runs instead of its shipped copy (tabBundlesCore.ts checked its signature, every file and that it
    // asks for exactly the shipped copy's abilities); a broken one falls back to the shipped copy here too.
    const upd = deps.bundles?.activeFor(id) ?? null
    if (upd) {
      const s = scanBuiltinDir(upd.dir, id, state, new Set(names))
      if (s.view.state === 'ready' && s.manifest?.version === upd.version) {
        if (s.manifest) names.add(s.manifest.name.toLowerCase())
        return { ...s, bundle: upd.id }
      }
    }
    return scanBuiltinDir(path.join(root, id), id, state, names)
  }

  function scanBuiltinDir(dir: string, id: string, state: StateFile, names: Set<string>): Scanned {
    const read = readManifest(dir, true)
    if (!read.ok) return { ...broken(id, dir, read.reason, read.raw), builtin: true }
    const m = read.manifest
    if (m.id !== id) return { ...broken(id, dir, `Its tab.json says its id is "${m.id}", but its folder is "${id}".`, m), builtin: true }
    names.add(m.name.toLowerCase())
    let folder: FolderHash
    try {
      folder = hashTabFolder(dir)
    } catch (e) {
      return { ...broken(id, dir, `It can’t be loaded: ${plain(e)}.`, m), builtin: true }
    }
    const rec: TabRecord = state.tabs[id] ?? { hash: '', at: 0 }
    const ok = apiSupported(m.apiVersion)
    const view: CustomTabView = {
      id,
      key: customTabKey(id),
      name: m.name,
      version: m.version,
      apiVersion: m.apiVersion,
      ...(m.description ? { description: m.description } : {}),
      state: ok ? 'ready' : 'needs-update',
      ...(ok ? {} : { reason: 'This Evani.App doesn’t run the version of the tab API it was built for. Update Evani.App.' }),
      approval: needsApproval(m.permissions) ? 'approved' : 'none',
      filesKey: folder.hash.slice(0, 16),
      asks: { tools: m.permissions.tools.map((name) => ({ name, words: toolWords(name) })), network: [...m.permissions.network] },
      // A core Go tab (TOOL-30) has no Allow / Turn off for agents: it is part of Evani.App.
      ...(offersAgents(m) ? { agents: rec.agentsOff && !goIsOwnersWord({ id, core: true }) ? ('off' as const) : ('approved' as const), agentsKey: agentsKeyOf(folder.hash, m) } : {}),
      via: 'builtin'
    }
    return { view, dir, manifest: m, hash: folder.hash, builtin: true }
  }

  // Which root each built-in tab is in (the first root that has it).
  const builtinDirs = (): Map<string, string> => {
    const out = new Map<string, string>()
    for (const root of deps.builtinRoots ?? []) {
      for (const id of BUILTIN_TAB_IDS) {
        if (out.has(id)) continue
        // Not offered on this PC (E.Mesh on a PC that can't run it): not listed at all, so it never looks broken there.
        if (deps.builtinOffered && !deps.builtinOffered(id)) continue
        try {
          if (fs.statSync(path.join(root, id, MANIFEST_FILE)).isFile()) out.set(id, root)
        } catch {
          // not in this root
        }
      }
    }
    return out
  }

  function scanOne(id: string, state: StateFile, names: Set<string>, version: string | null = null): Scanned {
    const dir = tabDir(id)
    if (!CUSTOM_TAB_ID_RE.test(id)) return broken(id, dir, 'Its folder name isn’t a valid tab id (lower-case letters, digits and dashes).')
    const read = readManifest(dir)
    if (!read.ok) return broken(id, dir, read.reason, read.raw)
    const m = read.manifest
    if (m.id !== id) return broken(id, dir, `Its tab.json says its id is "${m.id}", but its folder is "${id}"; they must match.`, m)
    const lname = m.name.toLowerCase()
    if (names.has(lname)) return broken(id, dir, `Another custom tab is already called "${m.name}".`, m)
    names.add(lname)
    try {
      const entry = path.join(dir, ...m.entry.split('/'))
      if (!fs.statSync(entry).isFile()) throw new Error()
    } catch {
      return broken(id, dir, `Its page "${m.entry}" (entry in tab.json) is missing.`, m)
    }
    let folder: FolderHash
    try {
      folder = folderDigest(dir, Date.now(), version)
    } catch (e) {
      return broken(id, dir, `It can’t be loaded: ${plain(e)}.`, m)
    }
    // Never trusted on sight: no record written by Evani.App (dropped in by hand, or the state
    // file was lost) means it needs the AI check first. No record is created here.
    const rec: TabRecord = state.tabs[id] ?? { hash: '', at: 0 }
    const key = permissionsKey(m.permissions)
    const view: CustomTabView = {
      id,
      key: customTabKey(id),
      name: m.name,
      version: m.version,
      apiVersion: m.apiVersion,
      ...(m.description ? { description: m.description } : {}),
      state: 'ready',
      approval: !needsApproval(m.permissions) ? 'none' : rec.approved === key ? 'approved' : 'needed',
      ...(needsApproval(m.permissions) ? { approvalKey: key } : {}),
      filesKey: folder.hash.slice(0, 16),
      asks: { tools: m.permissions.tools.map((name) => ({ name, words: toolWords(name) })), network: [...m.permissions.network] },
      ...(offersAgents(m) ? { agents: rec.agentsOff ? ('off' as const) : ('approved' as const), agentsKey: agentsKeyOf(folder.hash, m) } : {}),
      ...(rec.source ? { via: rec.source.via } : {}),
      ...(rec.source?.galleryId ? { galleryId: rec.source.galleryId } : {})
    }
    const src = rec.source
    const match = (sha256: string | undefined, files: string[]) =>
      deps.blockedBy?.({
        id,
        version: src?.version ?? m.version,
        ...(sha256 ? { sha256 } : {}),
        files,
        ...(src?.galleryId ? { galleryId: src.galleryId } : {}),
        fromPackage: src?.via === 'import' || src?.via === 'gallery' || !!src?.origin
      }) ?? null
    // The package as installed, the package it first came from, and the folder as it is now (a copy
    // written by hand or by a tool matches too).
    const withdrawn =
      match(src?.sha256, [...(src?.files ? [src.files] : []), folder.fingerprint]) ??
      (src?.origin ? match(src.origin.sha256, src.origin.files ? [src.origin.files] : []) : null)
    if (withdrawn) {
      view.state = 'broken'
      view.reason = `Evani withdrew this tab: ${withdrawn.reason}`
      return { view, dir, manifest: m, hash: folder.hash, withdrawn: true }
    }
    if (!apiSupported(m.apiVersion)) {
      view.state = 'needs-update'
      view.reason =
        m.apiVersion > Math.max(...SUPPORTED_API_MAJORS)
          ? `It was written for a newer version of the custom tab API (v${m.apiVersion}) than this Evani.App has (v${Math.max(...SUPPORTED_API_MAJORS)}). Update Evani.App, or ask the AI to update the tab.`
          : `It was written for an older version of the custom tab API (v${m.apiVersion}) that this Evani.App no longer runs (it runs v${SUPPORTED_API_MAJORS.join(', v')}). Ask the AI to update the tab (custom_tab_check says what to change).`
    } else if (!rec.hash) {
      view.state = 'needs-check'
      view.reason = 'It was added by hand, outside Evani.App. It needs the AI check before it can load: choose Check with AI in Settings › Tabs.'
    } else if (rec.hash !== folder.hash) {
      view.state = 'needs-check'
      view.reason = 'Its files changed outside Evani.App since it was last checked. It needs the AI check before it can load again: choose Check with AI in Settings › Tabs.'
    }
    const importBlock = deps.importBlockReason?.(id)
    if (importBlock) { view.state = 'needs-check'; view.reason = importBlock }
    return { view, dir, manifest: m, hash: folder.hash }
  }

  // Every tab in the folder, checked. Never throws: a bad tab is flagged.
  function scan(forList = false): Scanned[] {
    const state = readState()
    const before = JSON.stringify(state)
    let ids: string[] = []
    try {
      ids = fs
        .readdirSync(paths.root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort()
    } catch {
      ids = []
    }
    const names = new Set<string>()
    const out: Scanned[] = []
    const version = forList && ids.length ? requestTabFolderVersion(paths.root) : null
    // The built-in tabs first: a folder of the same id in custom-tabs can't take their place.
    const builtins = builtinDirs()
    for (const [id, root] of builtins) {
      try {
        out.push(scanBuiltin(root, id, state, names))
      } catch (e) {
        out.push({ ...broken(id, path.join(root, id), `It can’t be loaded: ${plain(e)}.`), builtin: true })
      }
    }
    for (const id of ids) {
      if (builtins.has(id)) continue // its id is a built-in tab's: the built-in one is the tab (create refuses the id)
      try {
        out.push(scanOne(id, state, names, version?.()))
      } catch (e) {
        out.push(broken(id, tabDir(id), `It can’t be loaded: ${plain(e)}.`))
      }
    }
    // Records of tabs that are gone go too (their approvals with them).
    for (const id of Object.keys(state.tabs)) if (!ids.includes(id) && !builtins.has(id)) delete state.tabs[id]
    if (JSON.stringify(state) !== before) {
      try {
        writeState(state)
      } catch {
        // read-only data folder: checked again next time
      }
    }
    cache = out
    // agentInfo(false) reads the same snapshot as this list, only for this turn.
    scannedState = state
    queueMicrotask(() => { if (scannedState === state) scannedState = undefined })
    return out
  }

  const current = () => cache ?? scan()
  const find = (id: string, fresh = false) => (fresh ? scan() : current()).find((t) => t.view.id === id) ?? null

  // ---- Serving ----

  function hostFor(id: string): string {
    let host = hostOf.get(id)
    // A page address that was served something other than the tab's pinned files is retired: the next open gets a fresh one.
    if (host && pinMarks.get(host)?.bad) {
      hosts.delete(host)
      hostOf.delete(id)
      host = undefined
    }
    if (!host) {
      host = `t${crypto.randomBytes(12).toString('hex')}`
      hostOf.set(id, host)
      hosts.set(host, id)
    }
    return host
  }

  const textReply = (status: number, text: string) =>
    new Response(text, { status, headers: { ...HEADERS, 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': ASSET_CSP } })

  const approvedNetwork = (t: Scanned): string[] => {
    if (!t.manifest || !t.manifest.permissions.network.length) return []
    if (t.builtin) return t.manifest.permissions.network
    const rec = readState().tabs[t.view.id]
    return rec?.approved === permissionsKey(t.manifest.permissions) ? t.manifest.permissions.network : []
  }

  // What each tab's page was served, kept in memory while the tab's files hash the same as when they were last checked
  // (Scanned.hash; a new check that finds other files drops it). Owner, 18 Nov 2026 (OWN-12): a tab opens within a second
  // even when the PC is busy; the Evani.commons page is ~110 files, and each read and check of one (two realpaths, two
  // stats, a read) waited in line on Evani.App's four file threads behind helpers' work. Only answers that were served
  // (200) are kept, by the address asked for; the newest tabs stay, up to SERVED_MAX_BYTES together.
  // pin: the file's SHA-256 as read from disk, CRLF read as LF (pinnedFileHash), for tabs with pinned files only.
  type ServedFile = { type: string; body: Buffer | string; pin?: string }
  const SERVED_MAX_BYTES = 48 * 1024 * 1024
  const served = new Map<string, { hash: string; bytes: number; files: Map<string, ServedFile> }>()
  const servedKey = (t: Scanned) => `${t.view.id}
${t.bundle ?? ''}
${t.dir}`
  function servedCopy(t: Scanned): { hash: string; bytes: number; files: Map<string, ServedFile> } | null {
    const key = servedKey(t)
    const c = served.get(key)
    if (!c) return null
    if (!t.hash || c.hash !== t.hash) {
      served.delete(key)
      return null
    }
    served.delete(key) // the newest at the end
    served.set(key, c)
    return c
  }
  function keepServed(t: Scanned, p: string, f: ServedFile): void {
    if (!t.hash) return
    const key = servedKey(t)
    let c = servedCopy(t)
    if (!c) {
      c = { hash: t.hash, bytes: 0, files: new Map() }
      served.set(key, c)
    }
    if (c.files.has(p)) return
    c.files.set(p, f)
    c.bytes += typeof f.body === 'string' ? Buffer.byteLength(f.body) : f.body.length
    let total = 0
    for (const v of served.values()) total += v.bytes
    for (const [k, v] of served) {
      if (total <= SERVED_MAX_BYTES || k === key) break
      served.delete(k)
      total -= v.bytes
    }
  }

  // What each page address of a tab with pinned files was served (deps.pinnedFiles; Launch Pad's release Start, ASK-26):
  // `bad` once any file it was served isn't the pinned file at that path (never cleared: that page can't be trusted
  // again, and the tab's next open gets a fresh address, hostFor), `entry` once its own page was served as pinned.
  const pinMarks = new Map<string, { bad: boolean; entry: boolean }>()
  function markServed(host: string, tab: Scanned, rel: string, hit: ServedFile): void {
    const pins = deps.pinnedFiles?.(tab.view.id)
    if (!pins) return
    const m = pinMarks.get(host) ?? { bad: false, entry: false }
    const want = Object.prototype.hasOwnProperty.call(pins, rel) ? pins[rel] : undefined
    if (!want || !hit.pin || hit.pin !== want) m.bad = true
    else if (rel === tab.manifest?.entry) m.entry = true
    pinMarks.set(host, m)
  }
  /** Whether the page at this address (the window's own frame address) is exactly the tab's pinned copy: every file it was served matched. */
  function pinnedNow(t: Scanned, frame: string | undefined): boolean {
    if (!frame || !deps.pinnedFiles?.(t.view.id)) return false
    if (hosts.get(frame) !== t.view.id || hostOf.get(t.view.id) !== frame) return false
    const m = pinMarks.get(frame)
    return !!m && !m.bad && m.entry
  }

  // The scheme's answer for a t<…> host (null: not a custom tab host; the artifact viewer answers it).
  async function serve(request: Request): Promise<Response | null> {
    let url: URL
    try {
      url = new URL(request.url)
    } catch {
      return null
    }
    if (url.protocol !== `${ARTIFACT_SCHEME}:` || !/^t[0-9a-f]{24}$/.test(url.host.toLowerCase())) return null
    const head = request.method === 'HEAD'
    if (request.method !== 'GET' && !head) return textReply(405, 'Method not allowed')
    const id = hosts.get(url.host.toLowerCase())
    const tab = id ? find(id) : null
    if (!tab || !tab.manifest) return textReply(404, 'This tab has closed')
    if (tab.view.state !== 'ready') return textReply(403, tab.view.reason ?? 'This tab can’t load right now')
    const origin = `${ARTIFACT_SCHEME}://${url.host.toLowerCase()}`
    let p = url.pathname
    try {
      if (p === BRIDGE_PATH) return new Response(head ? null : bridgeScript(tab.bundle ?? null), { status: 200, headers: { ...HEADERS, 'content-type': 'text/javascript; charset=utf-8', 'content-security-policy': ASSET_CSP } })
      if (p.startsWith('/_evani/')) return textReply(404, 'Not found')
      if (p === '/' || p === '') p = `/${tab.manifest.entry}`
      let rel: string
      try {
        rel = decodeURIComponent(p).replace(/^\/+/, '')
      } catch {
        return textReply(400, 'Bad address')
      }
      const low = rel.toLowerCase()
      if (low === DATA_DIR || low.startsWith(`${DATA_DIR}/`)) return textReply(404, 'Not found')
      // A file of this tab served before, while its files are still the ones last checked: from memory, with no disk
      // reads behind other work on Evani.App's file threads (servedCopy). Otherwise read and checked as before.
      let hit = servedCopy(tab)?.files.get(p)
      if (!hit) {
        const file = await servedFile(tab.dir, p)
        if (!file || !inside(tab.dir, file)) return textReply(404, 'Not found')
        const st = await fs.promises.stat(file)
        if (st.size > MAX_TAB_FILE_BYTES) return textReply(413, 'Too large')
        const type = servedMime(file) ?? 'application/octet-stream'
        const raw = await fs.promises.readFile(file)
        hit = type.startsWith('text/html') ? { type, body: withBridge(raw.toString('utf8')) } : { type, body: raw }
        if (deps.pinnedFiles?.(tab.view.id)) hit.pin = pinnedFileHash(raw)
        keepServed(tab, p, hit)
      }
      // A tab with pinned files: what this page address was served, file by file (pinnedNow).
      markServed(url.host.toLowerCase(), tab, rel, hit)
      const { type } = hit
      if (type.startsWith('text/html')) {
        const html = hit.body as string
        // A built-in tab's entry page: the ready handshake of a signed update starts (tabBundlesCore.ts).
        if (tab.builtin && !head && rel === tab.manifest.entry) deps.bundles?.pageServed(tab.view.id, tab.bundle ?? null)
        return new Response(head ? null : html, {
          status: 200,
          headers: {
            ...HEADERS,
            'content-type': 'text/html; charset=utf-8',
            // Evani.commons (built in) may frame its scene view: 127.0.0.1 only, and only addresses Evani.App handed out (tabFramesCore.ts).
            'content-security-policy': customTabCsp(origin, approvedNetwork(tab), tab.builtin && tab.view.id === COMMONS_TAB_ID ? [TAB_FRAME_SOURCE] : []),
            'permissions-policy': TAB_PERMISSIONS_POLICY
          }
        })
      }
      const body = hit.body as Buffer
      return new Response(head ? null : (body as unknown as BodyInit), {
        status: 200,
        headers: { ...HEADERS, 'content-type': type, 'content-security-policy': ASSET_CSP, 'access-control-allow-origin': '*' }
      })
    } catch {
      return textReply(500, 'Could not read it')
    }
  }

  // One tab checked again from disk (its manifest, files and record), the others as last read: opening a tab no longer
  // reads every tab's folder again on Evani.App's one thread (OWN-12). The same checks as scan(): another tab's name is
  // taken by the tabs that loaded; a built-in tab's id is the built-in one. A tab that isn't there any more, or the first
  // look of all, reads them all (scan()).
  function rescanOne(id: string): Scanned | null {
    if (!cache) return find(id, true)
    const builtins = builtinDirs()
    const root = builtins.get(id)
    const ownDir = !root && CUSTOM_TAB_ID_RE.test(id) && fs.existsSync(tabDir(id))
    if (!root && !ownDir) return find(id, true)
    const state = readState()
    const names = new Set(cache.filter((t) => t.view.id !== id && t.manifest && t.view.state !== 'broken').map((t) => t.manifest!.name.toLowerCase()))
    let fresh: Scanned
    try {
      fresh = root ? scanBuiltin(root, id, state, names) : scanOne(id, state, names)
    } catch (e) {
      fresh = root ? { ...broken(id, path.join(root, id), `It can’t be loaded: ${plain(e)}.`), builtin: true } : broken(id, tabDir(id), `It can’t be loaded: ${plain(e)}.`)
    }
    const i = cache.findIndex((t) => t.view.id === id)
    scannedState = undefined
    cache = i >= 0 ? [...cache.slice(0, i), fresh, ...cache.slice(i + 1)] : [...cache, fresh]
    return fresh
  }

  // Open a tab (from the window): checked again from disk; its address when it can load.
  function open(id: string): { ok: true; url: string; view: CustomTabView } | { ok: false; view: CustomTabView | null } {
    const tab = rescanOne(String(id))
    if (!tab || tab.view.state !== 'ready' || !tab.manifest) return { ok: false, view: tab?.view ?? null }
    const entry = tab.manifest.entry.split('/').map(encodeURIComponent).join('/')
    return { ok: true, url: `${ARTIFACT_SCHEME}://${hostFor(tab.view.id)}/${entry}`, view: tab.view }
  }

  // ---- The user's own clicks (never reachable from a tab or a tool) ----

  // Allow on the approval card. `shownKey`: the permissions the card showed; a tab whose
  // permissions changed since gets asked again rather than approved blind.
  function approve(id: string, shownKey: string): CustomTabView {
    const tab = find(String(id), true)
    if (!tab?.manifest) throw new Error('That custom tab isn’t there any more.')
    const key = permissionsKey(tab.manifest.permissions)
    if (shownKey !== key) throw new Error('The tab asked for something different since the card was shown. Look again.')
    const s = readState()
    // Allowing permissions never trusts files: a tab with no record needs Check with AI first.
    const prev = s.tabs[tab.view.id]
    if (!prev?.hash) throw new Error('Check this tab with AI first (Settings › Tabs), then allow what it asks for.')
    s.tabs[tab.view.id] = { ...prev, approved: key }
    writeState(s)
    log({ tab: tab.view.id, event: 'approved', tools: tab.manifest.permissions.tools, network: tab.manifest.permissions.network })
    const view = find(tab.view.id, true)!.view // read again first: the window is sent the new state
    deps.changed?.()
    return view
  }

  // Take back an approval (the tab's "Not allowed" state again).
  function revoke(id: string): void {
    const s = readState()
    if (s.tabs[id]?.approved) {
      delete s.tabs[id].approved
      writeState(s)
      log({ tab: id, event: 'revoked' })
      scan()
      deps.changed?.()
    }
  }

  // Check with AI accepted: only customTabSharingCore.ts calls this, after the folder was exported,
  // reviewed (static checks plus two AI passes, not blocked) and the user confirmed the report.
  // `folderHash` is the hash of exactly the files that were reviewed; the folder is hashed again
  // now and must still match, so a file changed after the review is never loaded.
  function acceptRecheck(id: string, folderHash: string, source: TabSource): CustomTabView {
    if (BUILTIN_TAB_IDS.includes(String(id))) throw new Error(BUILTIN_WORDS)
    const tab = find(String(id), true)
    if (!tab?.manifest || !tab.hash) throw new Error('That custom tab can’t be loaded.')
    if (tab.withdrawn) throw new Error(tab.view.reason ?? 'Evani withdrew this tab.')
    if (!folderHash || tab.hash !== folderHash) throw new Error('Its files changed after the AI check, so it wasn’t loaded. Check it with AI again.')
    const s = readState()
    const prev = s.tabs[tab.view.id]
    const now = deps.now()
    // A tab first installed from the gallery keeps its gallery id and version, and one installed from a
    // package keeps that package's fingerprints (origin), so the block list still applies.
    const p = prev?.source
    const origin = p?.origin ?? (p && (p.via === 'import' || p.via === 'gallery') ? { via: p.via, ...(p.sha256 ? { sha256: p.sha256 } : {}), ...(p.files ? { files: p.files } : {}) } : undefined)
    const keep = p ? { ...(p.galleryId ? { galleryId: p.galleryId } : {}), ...(p.version ? { version: p.version } : {}), ...(origin ? { origin } : {}) } : {}
    s.tabs[tab.view.id] = { ...(prev ?? {}), hash: folderHash, at: now, source: { ...source, ...keep, at: now } }
    writeState(s)
    log({ tab: tab.view.id, event: 'rechecked', hash: folderHash, level: source.level, runtime: source.runtime })
    const view = find(tab.view.id, true)!.view // read again first: the window is sent the new state
    deps.changed?.()
    return view
  }

  // ---- The bridge ----

  // A built-in tab's files are the app's, read only: its storage is in the data folder instead.
  const dataDirOf = (t: Scanned) => (t.builtin ? path.join(deps.dataDir, BUILTIN_TAB_DATA_DIR, t.view.id) : path.join(t.dir, DATA_DIR))
  // Evani.commons: one shared library, its own board per project (commonsBoardsCore.ts). The board saved before that
  // stays in its file for the one project it belongs to; every other project has its own file, empty at first.
  const commonsBoards = createCommonsBoards({
    dir: path.join(deps.dataDir, BUILTIN_TAB_DATA_DIR, COMMONS_TAB_ID),
    assetStudioFile: path.join(paths.root, ASSET_STUDIO_TAB_ID, DATA_DIR, 'storage.json'),
    now: () => deps.now(),
    log: (line) => console.log(line)
  })
  const perProject = (t: Scanned) => t.builtin === true && t.view.id === COMMONS_TAB_ID
  const storageFile = (t: Scanned, project: BoardProject) => (perProject(t) ? commonsBoards.storageFile(project) : path.join(dataDirOf(t), 'storage.json'))

  // An empty stored value: nothing, an empty text, list or object.
  const isEmptyStored = (v: unknown): boolean =>
    v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0)

  // What a tab's storage file holds. A file that isn't there is empty. A file that can't be read (locked for a moment, a disk
  // error) is an error, never "empty": a tab told "nothing stored" starts afresh and its next save overwrites the real data
  // (the Evani.commons catch-up sends were lost this way). A file that is there but isn't JSON reads as empty; writeStorage
  // keeps a copy of it before replacing it.
  //
  // The last parsed copy of each storage file is kept, known by the file's size and change time, and given again while the file
  // is unchanged (2026-11-08: the Evani.commons tab makes ~170 calls a minute, and each storage read, save, key list and ratings
  // read parsed its 1.6 MB board again on Evani.App's one thread). A file changed by anyone else has another size or time and is
  // read again. What it returns is shared: callers only read it; a save changes a shallow copy and puts that here once written.
  const parsed = new Map<string, { size: number; mtimeMs: number; data: Record<string, unknown> }>()
  const statOf = (file: string): { size: number; mtimeMs: number } | null => {
    try {
      const s = fs.statSync(file)
      return { size: s.size, mtimeMs: s.mtimeMs }
    } catch {
      return null
    }
  }
  const unchanged = (file: string, st: { size: number; mtimeMs: number } | null = statOf(file)) => {
    const was = parsed.get(file)
    return was && st && was.size === st.size && was.mtimeMs === st.mtimeMs ? was : null
  }
  function readStorage(t: Scanned, project: BoardProject): Record<string, unknown> {
    const file = storageFile(t, project)
    const st = statOf(file)
    const was = unchanged(file, st)
    if (was) return was.data
    let text = ''
    for (let i = 0; ; i++) {
      try {
        text = fs.readFileSync(file, 'utf8')
        break
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
          parsed.delete(file)
          return {}
        }
        if (i >= 2) throw new Error('its stored data can’t be read right now; try again in a moment')
      }
    }
    try {
      const raw = JSON.parse(text)
      const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
      // Kept only when the file didn't change while it was read (the size read matches); otherwise read again next time.
      if (st && Buffer.byteLength(text) === st.size) parsed.set(file, { ...st, data })
      else parsed.delete(file)
      return data
    } catch {
      parsed.delete(file)
      return {}
    }
  }

  // Evani.commons: what belongs to an asset (references and their pictures, scored rounds, reviews sent back) is global, one
  // store for every project (commonsGlobalCore.ts). Its "refs.*" keys read and write there; each board's scored rounds are
  // copied there as they are saved. The boards and Evani.Dev's files stay as they are (only read).
  const commonsGlobal = commonsGlobalFor(deps.dataDir, () => deps.now(), (line) => console.log(line))
  // Each asset's progress (status, column, trusted stars), the same in every project; the work stays each board's own.
  const assetState = assetStateFor(commonsGlobal.dir, {
    now: () => deps.now(),
    pictureOf: (b, c, r) => commonsGlobal.rounds()[`${b}|${c}|${r}`]?.pic,
    log: (line) => console.log(line)
  })
  const boardIdOf = (project: BoardProject): string => (commonsBoards.storageFile(project) === commonsBoards.sharedFile ? 'shared' : projectBoardFolder(project.id))
  const readBoardFile = (file: string): Record<string, unknown> | null => {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
    } catch {
      return null
    }
  }
  // A board's project's current name (the shared board: the project recorded as its owner), for the shared tree.
  const boardProjectName = (b: string): string | undefined => {
    if (b === 'shared') {
      const owner = readBoardFile(path.join(deps.dataDir, BUILTIN_TAB_DATA_DIR, COMMONS_TAB_ID, BOARD_OWNER_FILE))
      return owner && typeof owner.projectId === 'string' ? (deps.project(owner.projectId)?.name ?? undefined) : undefined
    }
    return deps.project(b)?.name ?? undefined
  }
  // A board's project (the shared board: the project recorded as its owner), for the account's block state.
  const boardProject = (b: string): { id: string; name: string; path: string } | null => {
    if (b === 'shared') {
      const owner = readBoardFile(path.join(deps.dataDir, BUILTIN_TAB_DATA_DIR, COMMONS_TAB_ID, BOARD_OWNER_FILE))
      const id = owner && typeof owner.projectId === 'string' ? owner.projectId : ''
      const p = id ? deps.project(id) : null
      return p ? { id, name: p.name, path: p.path } : null
    }
    const p = deps.project(b)
    return p ? { id: b, name: p.name, path: p.path } : null
  }
  // One block state for the whole account (commonsBlocksCore.ts): holds, leases, handovers and linked PCs' snapshots. Boards are
  // only read here (a pick-up copies the old column's work into the asking tab's answer; the old board is never written).
  const blocks = createBlocks({
    file: path.join(commonsGlobal.dir, BLOCKS_FILE),
    now: () => deps.now(),
    store: () => assetState.raw(),
    thisPc: () => deps.blocksLink?.thisPc() ?? { id: '', name: '' },
    readBoard: (b) => {
      const file = b === 'shared' ? commonsBoards.sharedFile : path.join(deps.dataDir, BUILTIN_TAB_DATA_DIR, COMMONS_TAB_ID, PROJECT_BOARDS_DIR, b, 'storage.json')
      const data = readBoardFile(file)
      if (!data) return null
      const p = boardProject(b)
      return { data, projectPath: p?.path || null, project: p?.name ?? '' }
    },
    aliveOf: (b) => {
      const p = boardProject(b)
      return p ? (deps.helperAliveAt?.(p.id, COMMONS_TAB_ID) ?? 0) : 0
    },
    ...(deps.blocksLink ? { send: (pc: string, body: Record<string, unknown>) => deps.blocksLink!.send(pc, body), peers: () => deps.blocksLink!.peers() } : {}),
    nameOf: (b) => boardProjectName(b),
    pictureOf: (b, c, r) => commonsGlobal.rounds()[`${b}|${c}|${r}`]?.pic,
    log: (line) => console.log(line)
  })
  deps.blocksLink?.onReceive((from, body) => void blocks.receive(from, body).catch((e) => console.log(`[commons-blocks] ${plain(e)}`)))
  // The live library copy on this PC (commonsLiveCore.ts keeps it; read only here, never fetched), re-read when it changes.
  let library: { mtimeMs: number; size: number; copy: { body: unknown; checkedAt: number | null } } | null = null
  const libraryCopy = (): { body: unknown; checkedAt: number | null } | undefined => {
    const file = path.join(commonsGlobal.dir, 'live', 'catalogue.json')
    try {
      const st = fs.statSync(file)
      if (library && library.mtimeMs === st.mtimeMs && library.size === st.size) return library.copy
      const o = JSON.parse(fs.readFileSync(file, 'utf8'))
      const copy = { body: o && typeof o === 'object' ? o.body : null, checkedAt: typeof o?.checkedAt === 'number' ? o.checkedAt : null }
      library = { mtimeMs: st.mtimeMs, size: st.size, copy }
      return copy
    } catch {
      library = null
      return undefined
    }
  }
  let globalMigrated = false
  const globalSynced = new Map<string, number>() // board -> when its references and pictures were last checked
  const absorbedData = new Map<string, Record<string, unknown>>() // board -> the parsed copy last taken in (readStorage)
  const harvestedData = new Map<string, Record<string, unknown>>() // board -> the parsed copy last harvested
  const GLOBAL_SYNC_MS = 30_000
  // Once per run: every board on this PC (and Evani.commons's references) into the global store, whichever project opens first.
  function migrateToGlobal(): void {
    if (globalMigrated) return
    globalMigrated = true
    const dir = path.join(deps.dataDir, BUILTIN_TAB_DATA_DIR, COMMONS_TAB_ID)
    const owner = readBoardFile(path.join(dir, BOARD_OWNER_FILE))
    const ownerId = owner && typeof owner.projectId === 'string' ? owner.projectId : ''
    const ownerProject = ownerId ? deps.project(ownerId) : null
    const boards: { board: string; file: string; root: string | null; name: string; rounds: boolean }[] = [
      { board: 'shared', file: commonsBoards.sharedFile, root: ownerProject?.path ?? null, name: ownerProject?.name ?? (typeof owner?.name === 'string' ? owner.name : ''), rounds: true },
      { board: 'asset-studio', file: path.join(paths.root, ASSET_STUDIO_TAB_ID, DATA_DIR, 'storage.json'), root: ownerProject?.path ?? null, name: ownerProject?.name ?? '', rounds: false }
    ]
    try {
      for (const folder of fs.readdirSync(path.join(dir, PROJECT_BOARDS_DIR))) {
        const p = deps.project(folder)
        boards.push({ board: folder, file: path.join(dir, PROJECT_BOARDS_DIR, folder, 'storage.json'), root: p?.path ?? null, name: p?.name ?? '', rounds: true })
      }
    } catch {
      /* no project boards yet */
    }
    for (const b of boards) {
      const data = readBoardFile(b.file)
      if (!data) continue
      try {
        commonsGlobal.absorbBoard(b.board, data, b.root)
        if (b.rounds) commonsGlobal.harvestBoard(b.board, b.name, data)
        if (b.rounds) assetState.takeBoard(b.board, b.name, data, b.file)
        commonsGlobal.fillPictures(b.root, true)
      } catch (e) {
        console.log(`[commons-global] couldn't take in board "${b.board}": ${plain(e)}`)
      }
    }
  }
  // Before a project's tab reads the global store: the migration, then (at most every 30 s) this board's own references
  // (a value written into it by an older version or the Evani.commons import) and pictures this project's folder has.
  function syncGlobal(t: Scanned, project: BoardProject, force = false): void {
    if (!perProject(t)) return
    try {
      migrateToGlobal()
      const board = boardIdOf(project)
      const last = globalSynced.get(board)
      if (!force && last !== undefined && deps.now() - last < GLOBAL_SYNC_MS) return
      globalSynced.set(board, deps.now())
      const data = readStorage(t, project)
      // The board as it was last taken in (the same parsed copy: the file hasn't changed since) has nothing new to give.
      if (absorbedData.get(board) !== data) {
        commonsGlobal.absorbBoard(board, data, project.path || null)
        absorbedData.set(board, data)
      }
      commonsGlobal.fillPictures(project.path || null)
    } catch (e) {
      console.log(`[commons-global] sync: ${plain(e)}`)
    }
  }
  // After a project's tab saved its board: its scored rounds and reviews into the global store (only when they changed).
  // The board as it was last harvested (the same parsed copy) is skipped: its rounds are in already.
  function harvestGlobal(t: Scanned, project: BoardProject, data: Record<string, unknown>): void {
    if (!perProject(t)) return
    const board = boardIdOf(project)
    if (harvestedData.get(board) === data) return
    try {
      commonsGlobal.harvestBoard(board, project.name, data)
      assetState.takeBoard(board, project.name, data, storageFile(t, project))
      harvestedData.set(board, data)
    } catch (e) {
      console.log(`[commons-global] rounds: ${plain(e)}`)
    }
  }

  // Evani.commons brings the installed Evani.commons tab's saved board in by itself, once (commonsImportCore.ts): read-only on
  // Evani.commons's data, the copy goes into this tab's own storage before its first read.
  const assetStudioImport = createAssetStudioImport({
    sourceFile: path.join(paths.root, ASSET_STUDIO_TAB_ID, DATA_DIR, 'storage.json'),
    targetFile: path.join(deps.dataDir, BUILTIN_TAB_DATA_DIR, COMMONS_TAB_ID, 'storage.json'),
    markerFile: path.join(deps.dataDir, BUILTIN_TAB_DATA_DIR, COMMONS_TAB_ID, IMPORT_MARKER_FILE),
    now: () => deps.now(),
    log: (line) => console.log(line)
  })
  // Only the built-in Evani.commons, only a bundle that reads the board as it is saved (1.5.2 on), and only in the project
  // whose board it is (Evani.Dev on the owner's PC: commonsBoards.importsAssetStudio), never in every project.
  const importsAssetStudio = (t: Scanned, project: BoardProject) => perProject(t) && tabReadsSplitBoard(t.manifest?.version) && commonsBoards.importsAssetStudio(project)
  const limitsOf = (t: Scanned) => (t.builtin ? { bytes: BUILTIN_STORAGE_BYTES, keys: BUILTIN_STORAGE_KEYS } : { bytes: MAX_STORAGE_BYTES, keys: MAX_STORAGE_KEYS })

  function writeStorage(t: Scanned, project: BoardProject, data: Record<string, unknown>): void {
    const file = storageFile(t, project)
    const dir = path.dirname(file)
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('its data folder is a link')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      fs.mkdirSync(dir, { recursive: true })
    }
    const text = JSON.stringify(data)
    const maxBytes = limitsOf(t).bytes
    if (Buffer.byteLength(text) > maxBytes) throw new Error(`the tab's storage would be over ${maxBytes / 1024 / 1024} MB`)
    // A stored file that isn't JSON is copied aside before it is replaced (one unchanged since it was parsed is JSON).
    if (!unchanged(file))
      try {
        JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch (e) {
        if (e instanceof SyntaxError) {
          try {
            fs.copyFileSync(file, `${file}.unreadable-${deps.now()}`)
          } catch {
            /* nothing more to keep */
          }
        }
      }
    const tmp = `${file}.tmp`
    parsed.delete(file)
    fs.writeFileSync(tmp, text)
    atomicRenameSync(tmp, file)
    // What was written is the parsed copy now (the file's own size and time, so a later change by anyone is still seen).
    const st = statOf(file)
    if (st && st.size === Buffer.byteLength(text)) parsed.set(file, { ...st, data })
  }

  function allowedTools(t: Scanned): string[] {
    if (!t.manifest) return []
    const rec = readState().tabs[t.view.id]
    if (!t.builtin && rec?.approved !== permissionsKey(t.manifest.permissions)) return []
    return t.manifest.permissions.tools.filter((n) => Object.prototype.hasOwnProperty.call(TAB_CALLABLE_TOOLS, n))
  }

  // The built-in E.Mesh tab's shipped copy, declaring the service ability (TOOL-47): the only tab E.Mesh's service answers.
  const serviceTab = (t: Scanned): boolean => t.builtin === true && t.view.id === EMESH_TAB_ID && !t.bundle && !!t.manifest?.abilities?.[SERVICE_ABILITY]

  function capabilities(t: Scanned, hidden: readonly string[] | undefined) {
    const tools = allowedTools(t).filter((n) => {
      const own = tabOfTool(fullToolName(n))
      return !own || isTabShown(hidden, own)
    })
    return {
      apiVersion: CUSTOM_TAB_API_VERSION,
      supported: [...SUPPORTED_API_MAJORS],
      methods: [...BRIDGE_METHODS, ...(serviceTab(t) ? SERVICE_VERBS.map((v) => SERVICE_METHODS[v]) : [])],
      tools,
      asked: t.manifest?.permissions.tools ?? [],
      approved: t.view.approval !== 'needed',
      network: approvedNetwork(t),
      abilities: Object.keys(t.manifest?.abilities ?? {}),
      storage: { maxBytes: limitsOf(t).bytes, maxValueBytes: MAX_STORAGE_VALUE_BYTES, maxKeys: limitsOf(t).keys }
    }
  }

  // One call from a tab's frame in a project. Always answers (a JSON-RPC result or error).
  // `runId`: the call comes from a hidden copy of the tab running an agent's action or read
  // (customTabActionsCore.ts); it has exactly the rights the tab's own page has.
  // `background`: the window's background copy of a tab with an open run (customTabKeepAlive.ts): the tab's own page's
  // rights, never visible and never a click (it can't press Go).
  // `frame`: the page address host the window loaded this page from (its own <iframe src>), for pinnedNow.
  async function call(ctx: { projectId: string; tabId: string; visible?: boolean; theme?: 'dark' | 'light'; runId?: string; gesture?: boolean; background?: boolean; frame?: string; agent?: { who: string; own: boolean; since?: number } }, req: TabRequest, signal?: AbortSignal): Promise<TabResponse> {
    const id = req.id
    const tabId = String(ctx.tabId ?? '')
    const mode = ctx.runId ? 'action' : 'tab'
    const entry: Record<string, unknown> = { tab: tabId, project: String(ctx.projectId ?? ''), method: req.method, ...(ctx.runId ? { run: String(ctx.runId).slice(0, 40) } : {}) }
    const answer = (r: TabResponse) => {
      log({ ...entry, ...(r.error ? { error: r.error.code } : { ok: true }) })
      return r
    }
    const t = find(tabId)
    if (!t || !t.manifest) return answer(rpcError(id, RPC.notLoadable, 'This custom tab isn’t there any more.'))
    if (t.view.state !== 'ready') return answer(rpcError(id, RPC.notLoadable, t.view.reason ?? 'This tab can’t load right now.'))
    const project = deps.project(String(ctx.projectId ?? ''))
    if (!project) return answer(rpcError(id, RPC.invalidParams, 'This project is no longer in Evani.App.'))
    const hidden = project.hiddenTabs
    const board: BoardProject = { id: String(ctx.projectId ?? ''), name: project.name, path: project.path }
    if (!isTabShown(hidden, t.view.key)) return answer(rpcError(id, RPC.hidden, `The ${t.view.name} tab is hidden in this project, so it can’t use Evani.App here.`))
    // The limit (src/shared/tabRate.ts): per copy of the tab (page, background copy, each action copy), starts of work apart
    // from reads, and a copy that just loaded (evani/initialize) starts afresh. A refusal says when to try again.
    const copy = ctx.runId ? `run:${String(ctx.runId).slice(0, 40)}` : ctx.background ? 'bg' : 'page'
    if (req.method === 'evani/initialize') rate.loaded(t.view.id, String(ctx.projectId ?? ''), copy)
    // Each load of the tab's own page is a session of its own (Load in Evani.dev's one-shot grant is kept per session).
    const pageKey = `${String(ctx.projectId ?? '')}\n${t.view.id}`
    if (req.method === 'evani/initialize' && copy === 'page') pageSessions.set(pageKey, ++pageSessionCount)
    const bundleOf = (x: unknown): string | null => (typeof x === 'string' && x.length <= 40 ? x : null)
    if (req.method === 'evani/initialize' && t.builtin) deps.bundles?.pageInitialized(t.view.id, bundleOf(req.params?.bundle))
    const verdict = rate.take(t.view.id, String(ctx.projectId ?? ''), copy, rateKindOf(req.method))
    if (!verdict.ok) return answer(rpcError(id, RPC.rateLimited, `Too many calls; slow down and try again in ${Math.max(1, Math.ceil(verdict.retryAfterMs / 1000))} s (error.data.retryAfterMs).`, { reason: 'rate', retryAfterMs: verdict.retryAfterMs }))
    const p = req.params ?? {}
    // The old Evani.commons board is retired while the new flow runs (commonsOldRetiredCore.ts): whatever its page does,
    // Evani.App starts, wakes, sends, claims and saves nothing for it. The new flow and scenes don't come through here.
    if (perProject(t)) {
      const retired = retiredPageCall(deps.commonsFlowNow?.() ?? 'old', req.method, p)
      if (retired) return answer(rpcError(id, OLD_RETIRED_RPC, retired, { reason: OLD_RETIRED_REASON }))
    }
    // E.Mesh's service (emeshServiceCore.ts, TOOL-47): only Evani.App's own E.Mesh tab as it ships (no signed update, no user
    // tab of the same id), never an agent's copy of it. Start, Stop and Install need a real click on that visible page just now,
    // the page exactly the shipped files (pinnedNow); the state needs none. The verb comes from the method's name, never from
    // anything the page sends: its params are not passed on at all.
    if (isServiceMethod(req.method)) {
      const verb = verbOfMethod(req.method)
      if (!verb || !serviceTab(t) || !deps.emeshService) return answer(rpcError(id, SERVICE_RPC.notAllowed, 'E.Mesh’s Start, Stop and Install are only for Evani.App’s own E.Mesh tab.'))
      if (ctx.runId) return answer(rpcError(id, SERVICE_RPC.notAllowed, 'E.Mesh’s Start, Stop and Install are for your own clicks in the E.Mesh tab; agents can’t use them.'))
      // Every call, the state included: the tab's folder on disk is exactly the files this Evani.App was built with (its
      // build-time pins, src/shared/emeshTabPins.ts), and this page was never served anything else. A file changed in place
      // after the build turns the service off until a reviewed update ships the tab again (the review's defect 5).
      const pins = deps.pinnedFiles?.(t.view.id)
      if (!pins || !folderMatchesPins(t.dir, pins) || (ctx.frame && pinMarks.get(ctx.frame)?.bad))
        return answer(rpcError(id, SERVICE_RPC.notAllowed, 'The E.Mesh tab’s files aren’t the ones this Evani.App shipped, so its Start, Stop and Install are off. An Evani.App update puts them back.'))
      const click = ctx.gesture === true && !ctx.background && ctx.visible !== false && pinnedNow(t, ctx.frame)
      try {
        const r = await deps.emeshService({ click, projectId: String(ctx.projectId) }, verb)
        return answer('result' in r ? rpcResult(id, r.result) : rpcError(id, r.error.code, r.error.message, r.error.data))
      } catch (e) {
        return answer(rpcError(id, RPC.internal, `It didn’t work: ${plain(e)}`.slice(0, 500)))
      }
    }
    // Evani.commons (commonsCore.ts): only a built-in tab that declares the "commons" ability.
    if (isCommonsMethod(req.method)) {
      if (!t.builtin || !t.manifest.abilities?.[COMMONS_ABILITY] || !deps.commons) return answer(rpcError(id, COMMONS_RPC.notAllowed, 'Evani.commons is for Evani.App’s own Evani.commons tab.'))
      // The clean rebuild's flow (src/main/commons/index.ts): its four calls go to the flow itself, never to the old desk.
      // Who is calling is Evani.App's own record of the call (an agent's action run), never one of its arguments.
      if (COMMONS_FLOW_METHODS.includes(req.method)) {
        if (!perProject(t) || !deps.commonsFlow) return answer(rpcError(id, COMMONS_RPC.notAllowed, 'The Evani.commons flow is for Evani.commons only.'))
        try {
          const page = !ctx.runId && !ctx.background
          const r = await deps.commonsFlow(
            { projectId: String(ctx.projectId), tabId: t.view.id, gesture: ctx.gesture === true && page && ctx.visible !== false, hidden: !page, ...(ctx.runId && ctx.agent ? { agent: { who: String(ctx.agent.who), own: ctx.agent.own === true, ...(typeof ctx.agent.since === 'number' && Number.isFinite(ctx.agent.since) ? { since: ctx.agent.since } : {}) } } : {}) },
            req.method,
            p
          )
          return answer('result' in r ? rpcResult(id, r.result) : rpcError(id, r.error.code, r.error.message, r.error.data))
        } catch (e) {
          return answer(rpcError(id, RPC.internal, `It didn’t work: ${plain(e)}`.slice(0, 500)))
        }
      }
      if (req.method === COMMONS_METHODS.assetStudio) return answer(rpcResult(id, importsAssetStudio(t, board) ? assetStudioImport.status() : { available: false, imported: false, newer: false }))
      if (req.method === COMMONS_METHODS.assetStudioBringIn) {
        if (!(ctx.gesture === true && !ctx.runId && !ctx.background && ctx.visible !== false)) return answer(rpcError(id, COMMONS_RPC.needsClick, 'Bringing in Evani.commons work needs a click in the visible tab.'))
        const r = importsAssetStudio(t, board) ? assetStudioImport.bringInNewer() : { ok: false, reason: 'This version of the tab can’t take Evani.commons’s board in.' }
        return answer(r.ok ? rpcResult(id, r) : rpcError(id, COMMONS_RPC.invalidParams, r.reason ?? 'Nothing was brought in.'))
      }
      // The global ratings: each asset's best score from every project's rounds, and (with an item) its rounds, newest first.
      if (req.method === COMMONS_METHODS.assets) {
        if (!perProject(t)) return answer(rpcError(id, COMMONS_RPC.notAllowed, 'The global ratings are for Evani.commons only.'))
        syncGlobal(t, board)
        harvestGlobal(t, board, readStorage(t, board))
        const f = (k: string) => (typeof p[k] === 'string' && (p[k] as string).length <= 200 ? { [k]: p[k] } : {})
        return answer(rpcResult(id, commonsGlobal.assets({ ...f('t'), ...f('c'), ...f('n'), ...f('style') })))
      }
      // Each asset's progress, the same in every project: this project's own board marks its own work (commonsAssetStateCore.ts).
      if (req.method === COMMONS_METHODS.assetStates) {
        if (!perProject(t)) return answer(rpcError(id, COMMONS_RPC.notAllowed, 'The shared asset progress is for Evani.commons only.'))
        syncGlobal(t, board)
        harvestGlobal(t, board, readStorage(t, board))
        const f = (k: string) => (typeof p[k] === 'string' && (p[k] as string).length <= 200 ? { [k]: p[k] } : {})
        return answer(rpcResult(id, { assets: assetState.view(boardIdOf(board), { ...f('t'), ...f('c'), ...f('n'), ...f('style') }) }))
      }
      // The Building-block tree, one view for every project (commonsAssetStateCore.ts treeView; docs/evani-commons.md 5.11):
      // every project's saved boards, each block from the project whose Workshop holds it, plus the published versions in the
      // live library copy on this PC. Read only: no board is written, nothing is fetched or sent.
      if (req.method === COMMONS_METHODS.treeState) {
        if (!perProject(t)) return answer(rpcError(id, COMMONS_RPC.notAllowed, 'The shared tree is for Evani.commons only.'))
        syncGlobal(t, board)
        harvestGlobal(t, board, readStorage(t, board))
        const style = typeof p.style === 'string' && p.style.length <= 60 ? p.style : undefined
        // The account's view (commonsBlocksCore.ts): the same tree plus linked PCs' blocks, each block's lease and handovers.
        void blocks.tick().catch(() => undefined)
        return answer(rpcResult(id, blocks.tree(boardIdOf(board), { style, catalogue: libraryCopy(), nameOf: boardProjectName })))
      }
      // The block a column works on (docs/as-account-blocks.md): claimed before its author starts, renewed while it works, and
      // picked up from another project or PC when it is idle there. Boards other than the asking one are only read.
      // Read only: what a start of this column would meet now (restart_column asks before it marks a column to start again).
      if (req.method === COMMONS_METHODS.blockCheck) {
        if (!perProject(t)) return answer(rpcError(id, COMMONS_RPC.notAllowed, 'Block holds are for Evani.commons only.'))
        syncGlobal(t, board)
        harvestGlobal(t, board, readStorage(t, board))
        const r = blocks.check(boardIdOf(board), board.name, p)
        if ('error' in r && typeof r.error === 'string') return answer(rpcError(id, RPC.invalidParams, r.error))
        return answer(rpcResult(id, r))
      }
      if (req.method === COMMONS_METHODS.blockClaim || req.method === COMMONS_METHODS.blockRenew || req.method === COMMONS_METHODS.blockAdopt) {
        if (!perProject(t)) return answer(rpcError(id, COMMONS_RPC.notAllowed, 'Block holds are for Evani.commons only.'))
        syncGlobal(t, board)
        harvestGlobal(t, board, readStorage(t, board))
        const own = boardIdOf(board)
        const r =
          req.method === COMMONS_METHODS.blockRenew
            ? { cols: blocks.renew(own, board.name, Array.isArray(p.cols) ? (p.cols as Record<string, unknown>[]).filter((x) => !!x && typeof x === 'object') : []) }
            : req.method === COMMONS_METHODS.blockClaim
              ? blocks.claim(own, board.name, p)
              : blocks.adopt(own, board.name, p)
        if ('error' in r && typeof r.error === 'string') return answer(rpcError(id, RPC.invalidParams, r.error))
        if (req.method !== COMMONS_METHODS.blockRenew) void blocks.tick(true).catch(() => undefined)
        return answer(rpcResult(id, r))
      }
      // A round's capture from the global store, by the name its rating gives (pic).
      if (req.method === COMMONS_METHODS.assetPicture) {
        if (!perProject(t)) return answer(rpcError(id, COMMONS_RPC.notAllowed, 'The global pictures are for Evani.commons only.'))
        const dataUrl = commonsGlobal.roundPicture(p.pic)
        return answer(dataUrl ? rpcResult(id, { dataUrl }) : rpcError(id, COMMONS_RPC.notFound, 'There is no such picture in the global store.'))
      }
      try {
        const page = !ctx.runId && !ctx.background
        const session = page && pageSessions.has(pageKey) ? `page-${pageSessions.get(pageKey)}` : ''
        // agent: an agent's action run (Evani.App's own record of the call, never an argument): a scene's helper answers so.
        const r = await deps.commons({ projectId: String(ctx.projectId), tabId: t.view.id, gesture: ctx.gesture === true && page && ctx.visible !== false, hidden: !page, visible: page && ctx.visible !== false, session, ...(ctx.runId && ctx.agent ? { agent: { who: String(ctx.agent.who), own: ctx.agent.own === true } } : {}) }, req.method, p)
        return answer('result' in r ? rpcResult(id, r.result) : rpcError(id, r.error.code, r.error.message, r.error.data))
      } catch (e) {
        return answer(rpcError(id, RPC.internal, `It didn’t work: ${plain(e)}`.slice(0, 500)))
      }
    }
    // Finished cards and pins (finishedCards.ts): any tab that declares the "chat" ability; declaring it is enough (no card).
    if (isChatMethod(req.method)) {
      if (!t.manifest.abilities?.[CHAT_ABILITY] || !deps.chat) return answer(rpcError(id, RPC.notAllowed, 'This tab’s manifest doesn’t declare abilities.chat, so it can’t post to your chat (custom_tab_guide, "Abilities").'))
      try {
        const r = await deps.chat({ projectId: String(ctx.projectId), tabId: t.view.id, tabName: t.view.name, gesture: ctx.gesture === true && !ctx.runId && !ctx.background && ctx.visible !== false }, req.method, p)
        return answer('result' in r ? rpcResult(id, r.result) : rpcError(id, r.error.code, r.error.message, r.error.data))
      } catch (e) {
        return answer(rpcError(id, RPC.internal, `It didn’t work: ${plain(e)}`.slice(0, 500)))
      }
    }
    // Its abilities (tabAbilitiesCore.ts): only what its manifest declares, with the owner's own Yes.
    if (isAbilityMethod(req.method)) {
      if (!deps.abilities || !t.hash) return answer(rpcError(id, RPC.methodNotFound, `There is no "${req.method}" here.`))
      // Evani.commons' Hold all is for every project on this PC (commonsHoldCore.ts, Bible REPO-43): under it Evani.App
      // itself starts and wakes none of the tab's helpers, whatever the page does.
      if (perProject(t) && (req.method === AGENT_METHODS.start || req.method === AGENT_METHODS.send)) {
        const h = holdNow(deps.dataDir, readStorage(t, board)[HOLD_KEY])
        if (holdIsOn(h)) return answer(rpcError(id, COMMONS_HOLD_RPC, holdRefusal(h), { reason: 'hold-all' }))
      }
      try {
        const r = await deps.abilities(
          { projectId: String(ctx.projectId), tabId: t.view.id, gesture: ctx.gesture === true && !ctx.runId && !ctx.background, ...(ctx.runId ? { runId: String(ctx.runId) } : {}), ...(ctx.runId && ctx.agent ? { agent: { who: String(ctx.agent.who), own: ctx.agent.own === true } } : {}) },
          { id: t.view.id, name: t.view.name, hash: t.hash, ...(t.manifest.abilities ? { abilities: t.manifest.abilities } : {}), ...(t.builtin ? { core: true } : {}) },
          req.method,
          p
        )
        return answer('result' in r ? rpcResult(id, r.result) : rpcError(id, r.error.code, r.error.message, r.error.data))
      } catch (e) {
        return answer(rpcError(id, RPC.internal, `It didn’t work: ${plain(e)}`.slice(0, 500)))
      }
    }
    // Copy and save (tabCopySaveCore.ts): free, no card, from a click on the visible tab only.
    if (COPY_SAVE_METHODS.includes(req.method)) {
      try {
        const r = await copySaveCall(deps.copySave, { gesture: ctx.gesture === true && !ctx.runId && ctx.visible !== false, hidden: !!ctx.runId }, req.method, p, { notAllowed: RPC.notAllowed, invalidParams: RPC.invalidParams, needsClick: ABILITY_RPC.needsClick, internal: RPC.internal }, entry)
        return answer('result' in r ? rpcResult(id, r.result) : rpcError(id, r.error.code, r.error.message))
      } catch (e) {
        return answer(rpcError(id, RPC.internal, `It didn’t work: ${plain(e)}`.slice(0, 500)))
      }
    }
    try {
      switch (req.method) {
        case 'evani/initialize':
          return answer(rpcResult(id, { apiVersion: CUSTOM_TAB_API_VERSION, mode, tab: { id: t.view.id, name: t.view.name, version: t.view.version }, capabilities: capabilities(t, hidden) }))
        case 'evani/capabilities':
          return answer(rpcResult(id, capabilities(t, hidden)))
        // The ready handshake (window.evani.loaded()): only a built-in tab running a signed update is waited for.
        case LOADED_METHOD:
          return answer(rpcResult(id, t.builtin && deps.bundles ? deps.bundles.pageReady(t.view.id, bundleOf(p.bundle)) : { ok: true }))
        case 'evani/env':
          return answer(
            rpcResult(id, {
              apiVersion: CUSTOM_TAB_API_VERSION,
              project: { name: project.name, folderName: path.basename(project.path) },
              theme: ctx.theme ?? deps.theme(), // what the window shows (dark or light)
              shown: true,
              visible: !ctx.runId && !ctx.background && ctx.visible !== false,
              ...(ctx.background && !ctx.runId ? { background: true } : {}), // the background copy kept for an open run
              mode // 'action': a hidden copy running an agent's action or read (evani.handleAction / handleRead)
            })
          )
        case 'tools/list':
          return answer(rpcResult(id, { tools: capabilities(t, hidden).tools.map((name) => ({ name, description: toolWords(name) })) }))
        case 'tools/call': {
          const name = typeof p.name === 'string' ? p.name.replace(/^mcp__vibedeck__/, '') : ''
          entry.tool = name
          const args = p.arguments === undefined ? {} : p.arguments
          if (!name) return answer(rpcError(id, RPC.invalidParams, 'tools/call needs a tool name.'))
          if (!args || typeof args !== 'object' || Array.isArray(args)) return answer(rpcError(id, RPC.invalidParams, 'arguments must be an object.'))
          if (!Object.prototype.hasOwnProperty.call(TAB_CALLABLE_TOOLS, name)) return answer(rpcError(id, RPC.notAllowed, `"${name}" isn’t a tool custom tabs can use.`))
          if (!t.manifest.permissions.tools.includes(name)) return answer(rpcError(id, RPC.notAllowed, `"${name}" isn’t in this tab’s manifest (permissions.tools).`))
          if (!allowedTools(t).includes(name)) return answer(rpcError(id, RPC.notApproved, 'The user hasn’t allowed this tab’s permissions yet (the card at the top of the tab).'))
          const own = tabOfTool(fullToolName(name))
          if (own && !isTabShown(hidden, own)) return answer(rpcError(id, RPC.hidden, `The ${tabLabel(own)} tab is hidden in this project, so its tools are closed.`))
          // gesture: a real click on this visible page just now (never a background or an agent's action copy).
          // pinned: this page is exactly the tab's pinned copy (pinnedNow; only tabs with pinned files, only the visible page).
          const ownPage = !ctx.runId && !ctx.background && ctx.visible !== false
          const result = await deps.runTool(String(ctx.projectId), name, args as Record<string, unknown>, signal, { tabId: t.view.id, mode, gesture: ctx.gesture === true && ownPage, pinned: ownPage && pinnedNow(t, ctx.frame) })
          const content = (Array.isArray(result?.content) ? result.content : [])
            .filter((c) => c && c.type === 'text')
            .map((c) => ({ type: 'text' as const, text: String(c.text ?? '').slice(0, MAX_TOOL_TEXT) }))
          return answer(rpcResult(id, { content, ...(result?.isError ? { isError: true } : {}) }))
        }
        case 'evani/storage/get': {
          const key = p.key
          if (typeof key !== 'string' || !STORAGE_KEY_RE.test(key)) return answer(rpcError(id, RPC.invalidParams, 'key must be 1-64 letters, digits, dots, dashes or underscores.'))
          if (importsAssetStudio(t, board)) assetStudioImport.ensure()
          // An asset's references: the global store, the same in every project.
          if (perProject(t) && isGlobalKey(key)) {
            syncGlobal(t, board)
            return answer(rpcResult(id, { value: commonsGlobal.refsGet(key) }))
          }
          // Hold all: the PC-wide record, else this board's own (commonsHoldCore.ts).
          if (perProject(t) && key === HOLD_KEY) return answer(rpcResult(id, { value: holdNow(deps.dataDir, readStorage(t, board)[HOLD_KEY]) }))
          const data = readStorage(t, board)
          const value = Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null
          return answer(rpcResult(id, { value: perProject(t) ? ownLoop(key, value, tabProjectName(project)) : value }))
        }
        case 'evani/storage/set': {
          const key = p.key
          if (typeof key !== 'string' || !STORAGE_KEY_RE.test(key)) return answer(rpcError(id, RPC.invalidParams, 'key must be 1-64 letters, digits, dots, dashes or underscores.'))
          const value = p.value === undefined ? null : p.value
          const text = JSON.stringify(value)
          if (text === undefined || Buffer.byteLength(text) > MAX_STORAGE_VALUE_BYTES) return answer(rpcError(id, RPC.invalidParams, `value must be JSON, up to ${MAX_STORAGE_VALUE_BYTES / 1024} KB.`))
          if (importsAssetStudio(t, board)) assetStudioImport.ensure()
          // An asset's references: merged into the global store item by item (never written over; a reference is never
          // removed: clearing the key changes nothing), with its pictures copied from this project's folder.
          if (perProject(t) && isGlobalKey(key)) {
            syncGlobal(t, board)
            if (value !== null) {
              if (!value || typeof value !== 'object' || Array.isArray(value)) return answer(rpcError(id, RPC.invalidParams, `"${key}" holds a look’s reference store (an object).`))
              commonsGlobal.refsPut(key, JSON.parse(text), { root: project.path || null })
            }
            return answer(rpcResult(id, { ok: true }))
          }
          // Hold all is for every project on this PC: a change is written PC-wide too, only now, never on a read.
          if (perProject(t) && key === HOLD_KEY && value !== null) writePcHold(deps.dataDir, JSON.parse(text))
          const data = { ...readStorage(t, board) } // a copy: the parsed one is shared (readStorage) and only replaced once written
          // A built-in tab's stored data is never replaced by nothing: a save that would turn a stored value into an empty text,
          // list or object (what a tab does after a refused read: it starts afresh and saves its empty record) is refused, and the
          // stored data stays. A null is a delete the tab asked for (storage.set(key, null), e.g. the parts of a board it
          // replaced) and goes through: refusing it left every replaced board behind (2026-11-07).
          if (t.builtin && value !== null && isEmptyStored(value) && Object.prototype.hasOwnProperty.call(data, key) && !isEmptyStored(data[key]))
            return answer(rpcError(id, RPC.invalidParams, `"${key}" already holds data; an empty value would wipe it, so nothing was changed.`, { reason: 'wipe-guard' }))
          // Evani.commons: the parts of replaced boards the tab couldn't clear go with this save.
          if (perProject(t)) for (const k of staleBoardParts(data, deps.now())) if (k !== key) delete data[k]
          if (value === null) delete data[key]
          else {
            if (!Object.prototype.hasOwnProperty.call(data, key) && Object.keys(data).length >= limitsOf(t).keys) return answer(rpcError(id, RPC.invalidParams, `up to ${limitsOf(t).keys} keys.`))
            data[key] = JSON.parse(text)
          }
          writeStorage(t, board, data)
          if (key === 'state') harvestGlobal(t, board, data) // scored rounds and reviews, for every project
          // Evani.commons: a column that reached its end shows its 3D model in the orchestrator chat (finishedModels.ts).
          if (key === 'state' && perProject(t) && board.id) deps.boardSaved?.(board.id, data)
          return answer(rpcResult(id, { ok: true }))
        }
        case 'evani/storage/keys': {
          if (importsAssetStudio(t, board)) assetStudioImport.ensure()
          const own = Object.keys(readStorage(t, board))
          if (!perProject(t)) return answer(rpcResult(id, { keys: own }))
          syncGlobal(t, board)
          const global = commonsGlobal.refKeys()
          return answer(rpcResult(id, { keys: [...own.filter((k) => !isGlobalKey(k)), ...global] }))
        }
        default:
          return answer(rpcError(id, RPC.methodNotFound, `There is no "${req.method}" in the custom tab API v${CUSTOM_TAB_API_VERSION}.`))
      }
    } catch (e) {
      return answer(rpcError(id, req.method === 'tools/call' ? RPC.toolFailed : RPC.internal, `It didn’t work: ${plain(e)}`.slice(0, 500)))
    }
  }

  // ---- Writing tabs (custom_tab_create / custom_tab_update only) ----

  function decodeFiles(files: unknown, roots: readonly string[] = []): { rel: string; body: Buffer }[] {
    if (files === undefined) return []
    if (!Array.isArray(files)) throw new Error('files must be a list of { path, content }')
    if (files.length > MAX_TAB_FILES) throw new Error(`up to ${MAX_TAB_FILES} files`)
    const out: { rel: string; body: Buffer }[] = []
    const seen = new Set<string>()
    for (const f of files as CreateFile[]) {
      const rel = f?.path
      const why = writablePathProblem(rel)
      if (why) throw new Error(why)
      if (!servedMime(rel)) throw new Error(`"${rel}": that kind of file can’t be in a tab (pages, scripts, styles, JSON, pictures, fonts, sound and video only)`)
      if (seen.has(rel.toLowerCase())) throw new Error(`"${rel}" is listed twice`)
      seen.add(rel.toLowerCase())
      let body: Buffer
      if (f.source !== undefined) {
        if (f.content !== undefined) throw new Error(`"${rel}": give content or source, not both`)
        if (!roots.length) throw new Error(`"${rel}": a source file needs a project to copy it from`)
        body = fileFromSource(f.source, rel, roots)
      } else {
        if (typeof f.content !== 'string') throw new Error(`"${rel}" needs its content as text (or a source file)`)
        body = f.encoding === 'base64' ? Buffer.from(f.content, 'base64') : Buffer.from(f.content, 'utf8')
      }
      if (body.length > MAX_TAB_FILE_BYTES) throw new Error(`"${rel}" is over ${MAX_TAB_FILE_BYTES / 1024 / 1024} MB`)
      out.push({ rel, body })
    }
    return out
  }

  // Write one file inside dir, never through a link and never outside it.
  function writeInside(dir: string, rel: string, body: Buffer): void {
    const full = path.resolve(dir, ...rel.split('/'))
    if (!inside(dir, full)) throw new Error(`"${rel}" is outside the tab's folder`)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    const realDir = fs.realpathSync(dir)
    const realParent = fs.realpathSync(path.dirname(full))
    if (keyOf(realParent) !== keyOf(realDir) && !inside(realDir, realParent)) throw new Error(`"${rel}" is outside the tab's folder`)
    try {
      if (fs.lstatSync(full).isSymbolicLink()) throw new Error(`"${rel}" is a link; it can't be written`)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    fs.writeFileSync(full, body)
  }

  function nameTaken(name: string, exceptId?: string): boolean {
    return scan().some((t) => t.view.id !== exceptId && t.manifest && t.manifest.name.toLowerCase() === name.toLowerCase())
  }

  // The files as Evani.App wrote them. `source`: where a new tab came from (an install passes it;
  // custom_tab_create is 'authored'). Without one (custom_tab_update) the old source stays whole: the
  // package's fingerprints and gallery id stay, so the block list still applies to a changed copy.
  function record(id: string, hash: string, source?: TabSource): void {
    const s = readState()
    const prev = s.tabs[id]
    const now = deps.now()
    let src: (TabSource & { at: number }) | undefined
    if (source) src = { ...source, at: now }
    else if (prev?.source) src = { ...prev.source }
    s.tabs[id] = { ...(prev ?? {}), hash, at: now, ...(src ? { source: src } : {}) }
    writeState(s)
  }

  function parseManifestArg(raw: unknown, name?: unknown): CustomTabManifest {
    let m = raw
    if (typeof m === 'string') {
      try {
        m = JSON.parse(m)
      } catch {
        throw new Error('manifest isn’t valid JSON')
      }
    }
    if (m && typeof m === 'object' && !Array.isArray(m) && typeof name === 'string' && name.trim()) m = { ...(m as object), name: name.trim() }
    const check = validateManifest(m)
    if (!check.ok) throw new Error(`the manifest has problems: ${check.errors.join('; ')}`)
    return check.manifest
  }

  // A new tab: checked fully first, written to a temporary folder, then moved into place.
  // `source` is only ever passed by the reviewed install (customTabSharingCore.ts), never from a tool's input.
  // `roots`: where a file's `source` may come from (the calling project's folder and the folders it may use).
  function create(args: { manifest: unknown; files: unknown; name?: unknown; roots?: readonly string[] }, source?: TabSource): CustomTabView & { notes?: string[] } {
    const m = parseManifestArg(args.manifest, args.name)
    const files = decodeFiles(args.files, args.roots)
    if (!files.some((f) => f.rel === m.entry)) throw new Error(`files must include the page "${m.entry}" (entry)`)
    if (m.icon && !files.some((f) => f.rel === m.icon)) throw new Error(`files must include the icon "${m.icon}"`)
    const total = files.reduce((n, f) => n + f.body.length, 0)
    if (total > MAX_TAB_BYTES) throw new Error(`the files are over ${MAX_TAB_BYTES / 1024 / 1024} MB together`)
    const notes = authoringChecks(files, m) // a block finding throws before anything is written
    // A tab Evani withdrew is never written again: not its package (by hash or by its files in any
    // ZIP), and not its gallery id from a package.
    const withdrawn = deps.blockedBy?.({
      id: m.id,
      version: source?.version ?? m.version,
      ...(source?.sha256 ? { sha256: source.sha256 } : {}),
      files: [...(source?.files ? [source.files] : []), filesFingerprint(files.map((f) => ({ path: f.rel, body: f.body })), crypto.createHash('sha256'))],
      ...(source?.galleryId ? { galleryId: source.galleryId } : {}),
      fromPackage: source?.via === 'import' || source?.via === 'gallery'
    })
    if (withdrawn) throw new Error(`Evani withdrew this tab, so it can’t be added: ${withdrawn.reason}`)
    const dir = tabDir(m.id)
    if (!inside(paths.root, dir)) throw new Error('bad id')
    if (fs.existsSync(dir)) throw new Error(`a custom tab "${m.id}" already exists; use custom_tab_update to change it`)
    if (nameTaken(m.name)) throw new Error(`another custom tab is already called "${m.name}"`)
    fs.mkdirSync(paths.root, { recursive: true })
    const tmp = path.join(paths.root, `.new-${m.id}-${crypto.randomBytes(4).toString('hex')}`)
    fs.mkdirSync(tmp)
    try {
      for (const f of files) writeInside(tmp, f.rel, f.body)
      fs.writeFileSync(path.join(tmp, MANIFEST_FILE), JSON.stringify(m, null, 2) + '\n')
      fs.mkdirSync(path.join(tmp, DATA_DIR))
      atomicRenameSync(tmp, dir)
    } catch (e) {
      rmRetrySync(tmp, { recursive: true, force: true })
      throw e
    }
    record(m.id, hashTabFolder(dir).hash, source ?? { via: 'authored' })
    log({ tab: m.id, event: 'created', files: files.length, via: source?.via ?? 'authored' })
    const view = find(m.id, true)!.view
    deps.changed?.()
    return notes.length ? { ...view, notes } : view
  }

  // Change a tab: a new manifest, files to write, files to delete (never data\ or outside it).
  function update(args: { id: unknown; manifest?: unknown; files?: unknown; remove?: unknown; roots?: readonly string[] }): CustomTabView & { notes?: string[] } {
    const id = String(args.id ?? '')
    if (BUILTIN_TAB_IDS.includes(String(id))) throw new Error(BUILTIN_WORDS)
    if (!CUSTOM_TAB_ID_RE.test(id)) throw new Error(`"${id}" isn’t a custom tab id`)
    const dir = tabDir(id)
    let st: fs.Stats
    try {
      st = fs.lstatSync(dir)
    } catch {
      throw new Error(`there is no custom tab "${id}"; custom_tab_list shows them`)
    }
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`"${id}" isn’t a plain folder`)
    // Changing a tab never blesses files Evani.App didn't write or check: a folder added by hand, or
    // one changed outside the tools since, needs Check with AI first (else this would be a way round it).
    const prevRec = readState().tabs[id]
    if (!prevRec?.hash) throw new Error(`the custom tab "${id}" was added outside Evani.App; the user must choose Check with AI in Settings › Tabs before it can be changed`)
    let before: string
    try {
      before = hashTabFolder(dir).hash
    } catch (e) {
      throw new Error(`it can’t be read: ${plain(e)}`)
    }
    if (before !== prevRec.hash) throw new Error(`the files of "${id}" changed outside Evani.App since it was last checked; the user must choose Check with AI in Settings › Tabs before it can be changed`)
    // A withdrawn tab stays off: changing its files must not switch it back on (its package's
    // fingerprints are kept on every change, record()).
    const current = find(id, true)
    if (current?.withdrawn) throw new Error(`${current.view.reason ?? 'Evani withdrew this tab.'} It can’t be changed; the user can remove it in Settings › Tabs`)
    let m: CustomTabManifest
    if (args.manifest !== undefined) {
      m = parseManifestArg(args.manifest)
      if (m.id !== id) throw new Error(`the manifest’s id must stay "${id}" (make a new tab for a new id)`)
      if (nameTaken(m.name, id)) throw new Error(`another custom tab is already called "${m.name}"`)
    } else {
      const read = readManifest(dir)
      if (!read.ok) throw new Error(`${read.reason} Pass a fixed manifest.`)
      m = read.manifest
    }
    const files = decodeFiles(args.files, args.roots)
    const remove = args.remove === undefined ? [] : args.remove
    if (!Array.isArray(remove)) throw new Error('remove must be a list of paths')
    for (const rel of remove) {
      const why = writablePathProblem(rel)
      if (why) throw new Error(why)
    }
    // Checked before anything changes: the page must still be there afterwards.
    if ((remove as string[]).some((r) => r.toLowerCase() === m.entry.toLowerCase()) && !files.some((f) => f.rel.toLowerCase() === m.entry.toLowerCase()))
      throw new Error(`the page "${m.entry}" (entry) is missing after this change; add it in files`)
    // The tab as it will be after this change gets the pattern checks first: a block finding throws
    // before any file is removed or written.
    const removed = new Set((remove as string[]).map(keyOf))
    const incoming = new Set(files.map((f) => keyOf(f.rel)))
    const kept = listTabFolder(dir)
      .list.filter((f) => keyOf(f.rel) !== keyOf(MANIFEST_FILE) && !removed.has(keyOf(f.rel)) && !incoming.has(keyOf(f.rel)))
      .map((f) => ({ rel: f.rel, body: fs.readFileSync(f.full) }))
    const notes = authoringChecks([...kept, ...files], m)
    for (const rel of remove as string[]) {
      const full = path.resolve(dir, ...rel.split('/'))
      if (!inside(dir, full)) throw new Error(`"${rel}" is outside the tab's folder`)
      try {
        const s = fs.lstatSync(full)
        if (s.isFile() || s.isSymbolicLink()) fs.rmSync(full)
        else throw new Error(`"${rel}" is a folder; list its files`)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      }
    }
    for (const f of files) writeInside(dir, f.rel, f.body)
    if (args.manifest !== undefined) fs.writeFileSync(path.join(dir, MANIFEST_FILE), JSON.stringify(m, null, 2) + '\n')
    fs.mkdirSync(path.join(dir, DATA_DIR), { recursive: true })
    try {
      const entry = path.join(dir, ...m.entry.split('/'))
      if (!fs.statSync(entry).isFile()) throw new Error()
    } catch {
      throw new Error(`the page "${m.entry}" (entry) is missing; add it in files`)
    }
    record(id, hashTabFolder(dir).hash)
    log({ tab: id, event: 'updated', files: files.length, removed: remove.length })
    const view = find(id, true)!.view
    deps.changed?.()
    return notes.length ? { ...view, notes } : view
  }

  // Delete a tab's folder (its storage too). Only after the user said yes (customTabs.ts asks).
  function remove(id: string): void {
    if (BUILTIN_TAB_IDS.includes(String(id))) throw new Error(BUILTIN_WORDS)
    if (!find(id, true)) throw new Error(`there is no custom tab "${id}"; custom_tab_list shows them`)
    const dir = tabDir(id)
    if (path.dirname(path.resolve(dir)) !== path.resolve(paths.root)) throw new Error('bad id')
    const st = fs.lstatSync(dir)
    if (st.isSymbolicLink()) fs.unlinkSync(dir)
    else rmRetrySync(dir, { recursive: true, force: true })
    const s = readState()
    delete s.tabs[id]
    writeState(s)
    const host = hostOf.get(id)
    if (host) hosts.delete(host)
    hostOf.delete(id)
    rate.forget(id)
    log({ tab: id, event: 'removed' })
    scan()
    deps.changed?.()
  }

  // ---- After an update ----

  // At launch: a different build than last time raises the notice (once), if there are tabs.
  function noteBuild(build: string): void {
    if (!build) return
    // Only your own tabs count: a core tab (Evani.commons) updates with Evani.App, so it never asks to be checked.
    const tabs = scan().filter((t) => !t.builtin) // may write new records first
    const s = readState()
    if (s.lastBuild === build) return
    if (s.lastBuild && tabs.length) s.noticeBuild = build
    s.lastBuild = build
    writeState(s)
  }

  // The once-per-update notice, plus tabs Evani withdrew (the block list) the user hasn't been told about.
  const withdrawnKey = (t: Scanned) => `${t.view.id}:${t.hash ?? ''}`
  function notice(): { show: boolean; tabs: CustomTabView[]; withdrawn: CustomTabView[] } {
    const s = readState()
    const seen = new Set(s.withdrawnSeen ?? [])
    const all = scan().filter((t) => !t.builtin) // your own tabs: a core tab is part of Evani.App (noteBuild)
    const withdrawn = all.filter((t) => t.withdrawn && !seen.has(withdrawnKey(t))).map((t) => t.view)
    // An update notice raised before core tabs were left out (Evani.commons alone) has nothing to list: not shown.
    const update = !!s.noticeBuild && s.noticeBuild !== s.noticeSeen && all.length > 0
    return { show: update || withdrawn.length > 0, tabs: update ? all.map((t) => t.view) : [], withdrawn }
  }

  function noticeSeen(): void {
    const s = readState()
    let dirty = false
    if (s.noticeBuild && s.noticeSeen !== s.noticeBuild) {
      s.noticeSeen = s.noticeBuild
      dirty = true
    }
    const keys = scan().filter((t) => t.withdrawn).map(withdrawnKey)
    const seen = new Set(s.withdrawnSeen ?? [])
    if (keys.some((k) => !seen.has(k))) {
      s.withdrawnSeen = [...new Set([...keys, ...(s.withdrawnSeen ?? [])])].slice(0, 200)
      dirty = true
    }
    if (dirty) writeState(s)
  }

  // ---- Agents' use of a tab's actions and reads (customTabActionsCore.ts has the rules) ----

  // A tab as agents' calls need it, read again from disk: its view, manifest and the key an agents
  // approval must match. Null when it isn't there. `fresh: false`: the caller has just read every tab
  // again itself (scan()), so the tabs aren't read once more for each one (a list of N tabs read them all
  // N times: PC freezes, 2026-11-18).
  function agentInfo(id: string, fresh = true): { view: CustomTabView; manifest?: CustomTabManifest; key?: string; always: string[] } | null {
    const t = find(String(id), fresh)
    if (!t) return null
    const rec = (scannedState ?? readState()).tabs[t.view.id]
    const key = t.manifest && t.hash ? agentsKeyOf(t.hash, t.manifest) : undefined
    const approved = !!key && rec?.agents?.key === key
    return { view: t.view, ...(t.manifest ? { manifest: t.manifest } : {}), ...(key ? { key } : {}), always: approved ? [...(rec!.agents!.always ?? [])] : [] }
  }

  // "Agents can use this tab: Allow" after a Turn off (only the owner's own click in Evani.App's window).
  // `key`: what the control showed; a tab that changed since is refused, so the control is shown again.
  function allowAgents(id: string, key: string): void {
    const info = agentInfo(id)
    if (!info?.key || info.key !== key) throw new Error('The tab changed since the card was shown. Ask again.')
    const s = readState()
    const { agentsOff: _off, ...rec } = s.tabs[info.view.id] ?? { hash: '', at: deps.now() }
    s.tabs[info.view.id] = { ...rec, agents: rec.agents?.key === key ? rec.agents : { key, always: [], at: deps.now() } }
    writeState(s)
    log({ tab: info.view.id, event: 'agents-approved' })
    scan()
    deps.changed?.()
  }

  // "Don't ask again for this action" (the owner's own click on a money-costing action's card).
  function alwaysAllow(id: string, key: string, action: string): void {
    const s = readState()
    const rec = s.tabs[id]
    const info = agentInfo(id)
    if (!rec || !info?.key || info.key !== key) return
    if (rec.agents?.key !== key) rec.agents = { key, always: [], at: deps.now() }
    if (!rec.agents.always.includes(action)) rec.agents.always.push(action)
    writeState(s)
    log({ tab: id, event: 'agents-always', action })
  }

  // "Agents can use this tab: Turn off" on the tab or in Settings › Tabs; it stands until his Allow.
  function revokeAgents(id: string): void {
    const s = readState()
    if (s.tabs[id] && !s.tabs[id].agentsOff) {
      delete s.tabs[id].agents
      s.tabs[id].agentsOff = deps.now()
      writeState(s)
      log({ tab: id, event: 'agents-revoked' })
      scan()
      deps.changed?.()
    }
  }

  // The columns of a per-project tab's board (Evani.commons: Evani.commons) the tab has closed (goal reached, max rounds,
  // stopped): their ids. Read from its saved board (cached while the file is unchanged); null for any other tab, or when
  // the board can't be read (then nothing is taken as closed). tabAbilitiesCore.ts roundOf: a closed column is over.
  const closedSeen = new WeakMap<object, ReadonlySet<string>>()
  function closedColumns(tabId: string, projectId: string): ReadonlySet<string> | null {
    const t = find(String(tabId))
    if (!t || !perProject(t)) return null
    const p = deps.project(String(projectId ?? ''))
    if (!p) return null
    try {
      const data = readStorage(t, { id: String(projectId), name: p.name, path: p.path })
      const was = closedSeen.get(data)
      if (was) return was
      const ids: ReadonlySet<string> = new Set(boardColumns(boardState(data)).filter(columnClosed).map((c) => c.id))
      closedSeen.set(data, ids)
      return ids
    } catch {
      return null
    }
  }

  return {
    paths,
    log,
    agentInfo,
    closedColumns,
    allowAgents,
    alwaysAllow,
    revokeAgents,
    scan: () => scan(true).map((t) => t.view),
    list: () => current().map((t) => t.view),
    manifestOf: (id: string) => find(id)?.manifest ?? null,
    // A ready tab as its abilities need it (tabAbilitiesCore.ts): the owner's Yes is tied to its files' hash.
    // Is the tab installed at all (even if its page isn't ready right now)?
    known: (id: string): boolean => !!find(String(id)),
    abilityTab: (id: string): { id: string; name: string; hash: string; abilities?: TabAbilities; core?: boolean } | null => {
      const t = find(String(id))
      return t?.manifest && t.hash && t.view.state === 'ready' ? { id: t.view.id, name: t.view.name, hash: t.hash, ...(t.manifest.abilities ? { abilities: t.manifest.abilities } : {}), ...(t.builtin ? { core: true } : {}) } : null
    },
    open,
    serve,
    call,
    approve,
    revoke,
    acceptRecheck,
    create,
    update,
    remove,
    noteBuild,
    notice,
    noticeSeen
  }
}

export type CustomTabs = ReturnType<typeof createCustomTabs>
