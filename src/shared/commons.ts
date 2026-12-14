// Evani.commons in Evani.App (docs/evani-commons.md, section 5): the built-in tab, the "commons" ability's bridge
// methods and what they answer, and the Share card. Pure: no Electron, no React. The package rules and the
// server's shapes are platform/protocol/commons.ts (shared with the server).

import { budgetKindOf, catalogueRefClassOf, COMMONS_RENDER_TIER, triangleBudget, type BudgetKind, type QualityTier } from '../../platform/protocol/commonsBudget'
import type { CommonsArea, CommonsItemCard, CommonsItemDetail, CommonsSubmissionView } from '../../platform/protocol/commons'
import { starsText100 } from '../../platform/protocol/commonsScore100'
import { evaniStyleName } from '../../platform/protocol/evaniStyles'
import { EMESH_TAB_ID } from './emeshService'

export type { CommonsArea, CommonsItemCard, CommonsItemDetail, CommonsSubmissionView } from '../../platform/protocol/commons'

// The built-in tabs Evani.App ships (resources/builtin-tabs/<id>/): on the tab bar in every project, trusted as the
// app's own code (no Check with AI), never changed by the custom_tab_* tools. Their storage lives in the data folder.
export const BUILTIN_TABS_DIR = 'builtin-tabs'
// A built-in tab's storage may hold more than a user tab's (5 MB, 500 entries): Evani.commons keeps Evani.commons's whole board
// (round pictures, references) and what it grows into. Each value stays under the 256 KB of every tab.
export const BUILTIN_STORAGE_BYTES = 16 * 1024 * 1024
export const BUILTIN_STORAGE_KEYS = 2000
export const BUILTIN_TAB_DATA_DIR = 'custom-tabs-data'
export const COMMONS_TAB_ID = 'evani-commons'
export const COMMONS_TAB_NAME = 'Evani.commons'
// E.Mesh (src/shared/emeshService.ts, TOOL-47): listed only on a PC that can run it (customTabsCore.ts builtinOffered).
export const BUILTIN_TAB_IDS: readonly string[] = [COMMONS_TAB_ID, EMESH_TAB_ID]

// Add column on an item another project's Workshop is working on (the owner, 28 Nov 2026; see REPO-43): the flow's answer
// { ok: false, code: 'elsewhere', go_to: { project } } names that project. The window goes there only for an answer to
// the owner's own click in the visible tab (CustomTabPage.tsx), never for an agent's command. Anything else: null.
export function commonsGoToOf(answer: unknown, here: string): string | null {
  if (typeof answer !== 'object' || answer === null) return null
  const a = answer as { ok?: unknown; code?: unknown; go_to?: { project?: unknown } }
  const to = a.ok === false && a.code === 'elsewhere' && typeof a.go_to === 'object' && a.go_to !== null ? a.go_to.project : null
  return typeof to === 'string' && /^[\w.-]{1,200}$/.test(to) && to !== here ? to : null
}

// The ability (tab.json: "abilities": { "commons": { "reason": "…" } }): for built-in tabs only.
export const COMMONS_ABILITY = 'commons'
export const COMMONS_METHODS = {
  status: 'evani/commons/status',
  list: 'evani/commons/list',
  item: 'evani/commons/item',
  published: 'evani/commons/published',
  download: 'evani/commons/download',
  share: 'evani/commons/share',
  submissions: 'evani/commons/submissions',
  // Evani.commons's saved board, brought into this tab by Evani.App itself (commonsImportCore.ts): what is there, and the quiet
  // "bring in newer Evani.commons work" (a click on the visible tab; it only reads Evani.commons's data).
  assetStudio: 'evani/commons/asset-studio',
  assetStudioBringIn: 'evani/commons/asset-studio/bring-in',
  // A better Official catalogue round, scored by a trusted reviewer, sent with no Share card (commonsCore.ts autoShare;
  // the owner's card answer, 2026-11-07: "Yes, send automatically"; Bible REPO-09). It still waits for his approval.
  autoShare: 'evani/commons/auto-share',
  // The same send's dry run (the tab's setup check, 1.5.105): every check autoShare makes before it uploads, with the same
  // code (commonsCore.ts checkSendPackage, checkSendServer), and nothing sent or recorded. No click needed: it only reads.
  sendCheck: 'evani/commons/send-check',
  // The tab's old "Send better catalogue rounds automatically" switch: gone since 2026-11-21 (REPO-09, sending is always on).
  // Kept so an older tab copy's call still answers: it changes nothing and says { on: true, always: true }.
  autoShareSetting: 'evani/commons/auto-share/setting',
  // The tab's error report (2026-11-12, the owner: "if the server is down send an error report"; Bible REPO-22):
  // { kind: "server-unreachable" | "send-failed", item, round, message, tries, at } → { ok: true, id? }. No card: it is kept
  // with Evani.App's own error reports, which go out only with the owner's consent. No click needed.
  reportError: 'evani/commons/report-error',
  // My items (unofficial, src/shared/commonsMine.ts): the owner's own items, saved once for the PC, never shared. The list
  // (every project sees the same), a new item (name, style, the owner's picture), and its reference put in this project.
  mine: 'evani/commons/mine',
  mineAdd: 'evani/commons/mine/add',
  mineUse: 'evani/commons/mine/use',
  register: 'evani/commons/register',
  registerNotNow: 'evani/commons/register/not-now',
  // A new reference picture for an item of your own (the owner's upload, or one ChatGPT made): the old picture is kept as a backup.
  mineReplace: 'evani/commons/mine/replace',
  // An item's reference picture, for the tab to show (tab 1.5.144, Bible REPO-44): { id, style? } → { dataUrl, sha256,
  // style }. Read only (no click): it copies nothing into the project.
  minePicture: 'evani/commons/mine/picture',
  // Delete one of your own items (tab 1.5.206): { id } → { removed, pictures, words }. Needs a click: off the list for the
  // whole PC, its picture folder to the Recycle Bin; nothing else and nothing online.
  mineRemove: 'evani/commons/mine/remove',
  // 5.77 (tab 1.5.207): Create draft's lock: an own item becomes an Evani.commons item of its own (a click; nothing is sent).
  mineDraft: 'evani/commons/mine/draft',
  // Scenes of your own (src/shared/commonsScenes.ts): one list for the PC, seen by every project. The list (no click), a new
  // scene, adding to one, and "Build on this scene" (a new scene that records its parent; the parent is never changed).
  // Community scenes: never certified, never sent from here.
  scenes: 'evani/commons/scenes',
  sceneAdd: 'evani/commons/scenes/add',
  sceneExtend: 'evani/commons/scenes/extend',
  sceneBuildOn: 'evani/commons/scenes/build-on',
  // "Build your own scene" (tab 1.5.143, src/main/commonsSceneDeskCore.ts): one scene and its 3D view's address (a read);
  // the owner's message in its chat (a new scene from the first one; its AI helper started or woken), Rename and Build
  // again (clicks); and the helper's answer, the tab action scene_reply (only from that scene's own helper).
  sceneOpen: 'evani/commons/scenes/open',
  sceneChat: 'evani/commons/scenes/chat',
  sceneRename: 'evani/commons/scenes/rename',
  sceneShow: 'evani/commons/scenes/show',
  sceneReply: 'evani/commons/scenes/reply',
  // The helper's scene commands (the tab action scene_cmd, 28 Nov 2026): read its scene, the blocks and the owner's own
  // items, copies of his pictures, an edit, a check, a build now; only from that scene's own helper, for its own scene.
  sceneWork: 'evani/commons/scenes/work',
  // Tab 1.5.146 (docs/evani-commons.md 5.25): a placed block's Remove (a click; the engine's `scene edit` in place), one
  // of the scenes' kept pictures ({ sha256 } → { dataUrl }, a read), the art styles a scene can take (a read), and a style
  // of the owner's own (a click: a name, its look, his pictures; kept on this PC, never sent).
  sceneEdit: 'evani/commons/scenes/edit',
  scenePicture: 'evani/commons/scenes/picture',
  sceneStyles: 'evani/commons/scenes/styles',
  styleAdd: 'evani/commons/styles/add',
  // Tab 1.5.150 (docs/evani-commons.md 5.28): the scene helper's model and effort. The choices (the column lists' helper
  // types and OpenAI models switched on in Settings), today's default and a scene's own pick (a read), and his change of
  // the lists on an open scene (a click; his next message uses it).
  sceneModels: 'evani/commons/scenes/models',
  sceneModel: 'evani/commons/scenes/model',
  // The global store (src/main/commonsGlobalCore.ts): each asset's best score from every project's rounds ({ t, c, n, style }
  // narrow it; with n, its rounds too), and a round's capture by the name a rating gives (pic). Read only, no click.
  assets: 'evani/commons/assets',
  assetPicture: 'evani/commons/asset-picture',
  // Each asset's progress, the same in every project (src/main/commonsAssetStateCore.ts): its status, column, rounds,
  // trusted stars and capture as the board with the most recent trusted result has them, every other board's in its history.
  // A round queued or running is shown as working only to its own project. ({ t, c, n, style } narrow it.) Read only, no click.
  assetStates: 'evani/commons/asset-states',
  // The Building-block tree, one view for every project (the owner's rule of 2026-11-14, his words in Bible REPO-43;
  // docs/evani-commons.md 5.11): every block's state from
  // every project's saved boards, each from the project whose Workshop holds it, with that project's name and goal, plus the
  // published versions in the live library copy on this PC. ({ style } narrows it.) Read only, no click, nothing sent.
  treeState: 'evani/commons/tree-state',
  // One block state for the whole account (src/main/commonsBlocksCore.ts, docs/as-account-blocks.md): the tree above now also
  // carries linked PCs' blocks and each block's lease (active, idle, expired) and handovers. Before an author starts writing
  // to a column the tab claims its block ({ t, c, n, style, col } → granted, wait, or adopt); while its columns work it renews
  // ({ cols: [...] } → each kept or lost); a block idle elsewhere is picked up ({ t, c, n, style, col } → the old column's
  // latest work, the handover recorded; never a write to the old column). No click: a tree run does these by itself.
  blockClaim: 'evani/commons/block-claim',
  blockRenew: 'evani/commons/block-renew',
  blockAdopt: 'evani/commons/block-adopt',
  // The same decision as blockClaim, read only (nothing granted or saved): the restart_column action asks it before it marks a
  // stopped column to start again, so an agent's restart never touches a block another project or PC is working on.
  blockCheck: 'evani/commons/block-check',
  // The live library (src/main/commonsLiveCore.ts, docs/evani-commons.md 5.7): the library lists, reference pictures and
  // classes, and the Official items with their published versions and stars, from the evani.app server, with the copy on
  // this PC answering at once and a refresh in the background ({ refresh: true } waits for the server). Read only, no click.
  catalogue: 'evani/commons/catalogue',
  // Load in Evani.dev (the Tree's Selected asset panel; the owner's confirmation relayed 2026-11-13; commonsLoadCore.ts,
  // docs/evani-commons.md 5.9): the item's load plan (made first when it is missing), built for the web with exactly its
  // features (or the material viewer for a catalogue material), shown in the project's Evani.dev tab with its params set.
  // Only from a real click on the visible tab, or once on that click's grant (loadInDevAfter).
  // → { loaded: true, where: "tab" } | { loaded: false, reason, fix? }
  loadInDev: 'evani/commons/load-in-dev',
  // The click's grant (commonsLoadCore.ts, docs/evani-commons.md 5.9): in the owner's click on Load, when the tab packs the
  // item or writes its plan again first, so that one click also covers the load that follows. Only from a real click.
  // { item, style, package?, plan? } → { granted: true, until, item, style, package, plan }
  loadInDevAfter: 'evani/commons/load-in-dev/after',
  // The owner certifies a new version of an item's reference prompt (Evani.Dev's v2 note; see REPO-29). Only his signed-in
  // Evani.app account (status().owner), only from a real click on the visible tab; the server refuses anyone else. { asset, style, prompt_id, from_version, text } → { ok: true, prompt_id, prompt_version,
  // prompt_sha256 } | { ok: false, why }
  updatePrompt: 'evani/commons/update-prompt',
  // The owner rolls an item's live version back to the version it was built on (the registry, 2026-11-22; docs/evani-commons.md
  // 10). Only his signed-in Evani.app account (status().owner), only from a real click on the visible tab; the server refuses
  // anyone else. { asset, style, why?, to_engine? } → { ok, why, to? }. Nothing in the tab changes a state by itself.
  rollback: 'evani/commons/rollback',
  // The clean rebuild's flow (src/main/commons/index.ts, docs/evani-commons.md 13; the plan's DESIGN 5.6). The page only
  // draws and sends the owner's clicks: `state` is everything it draws (the gate, the columns, the blocks, the log, the
  // running versions), `cmd` one command ({ type: "go" | "go.all" | "stop" | "hold" | "lift" | "column.add" |
  // "column.remove" | "retry", … }; go.all is the owner's click only). The two helper proofs arrive through the tab's actions round_built and round_reviewed, which hand
  // their arguments on unchanged: Evani.App knows the caller from its own record of the call, never from an argument.
  // With the setting commons.flow "old" (the default) `state` answers { flow: "old", versions } and the rest is refused.
  flowState: 'evani/commons/state',
  // A kept picture or prompt of the new flow, by its SHA-256 ({ sha256 } → { ok, kind: "picture", url } | { ok, kind: "text",
  // text }), for the Workshop cards' pictures (tab 1.5.141). Read only, no click.
  flowFile: 'evani/commons/file',
  flowCmd: 'evani/commons/cmd',
  roundBuilt: 'evani/commons/round-built',
  roundReviewed: 'evani/commons/round-reviewed'
} as const
export const COMMONS_METHOD_LIST: readonly string[] = Object.values(COMMONS_METHODS)
export const isCommonsMethod = (m: string): boolean => COMMONS_METHOD_LIST.includes(m)
// The new flow's calls (routed to src/main/commons/index.ts, not to the old desk).
export const COMMONS_FLOW_METHODS: readonly string[] = [COMMONS_METHODS.flowState, COMMONS_METHODS.flowFile, COMMONS_METHODS.flowCmd, COMMONS_METHODS.roundBuilt, COMMONS_METHODS.roundReviewed]
// Which flow runs: the old one (the tab's own, held) unless the setting says exactly "new". The owner's later switch
// (the rebuild's step X-2); there is no Settings row for it.
export type CommonsFlowSetting = 'old' | 'new'
export const commonsFlowOf = (settings: { commons?: { flow?: unknown } | null } | null | undefined): CommonsFlowSetting => (settings?.commons?.flow === 'new' ? 'new' : 'old')
// The switch-over itself (the rebuild's steps M-3 and X-2, src/main/commons/switchOver.ts): the migration's real run and
// the command that sets commons.flow are closed while this is false. The owner's switch-over answer ("Yes, switch over",
// 2026-11-24, on Evani.Dev's card) opened them (tab 1.5.130). Opening them moves nothing: the flow stays "old" until the
// owner's (or the orchestrator's, on his words) `switch` command, and nothing ever lifts Hold all.
export const COMMONS_SWITCH_OPEN: boolean = true
// Answered when a flow call is made while the old flow runs.
export const COMMONS_FLOW_OFF = 'flow-off'
// Writes into the project or shows a card: only from a real click on the visible tab.
export const COMMONS_CLICK_METHODS: readonly string[] = [COMMONS_METHODS.download, COMMONS_METHODS.share, COMMONS_METHODS.assetStudioBringIn, COMMONS_METHODS.autoShareSetting, COMMONS_METHODS.mineAdd, COMMONS_METHODS.mineUse, COMMONS_METHODS.mineReplace, COMMONS_METHODS.mineRemove, COMMONS_METHODS.mineDraft, COMMONS_METHODS.registerNotNow, COMMONS_METHODS.sceneAdd, COMMONS_METHODS.sceneExtend, COMMONS_METHODS.sceneBuildOn, COMMONS_METHODS.sceneChat, COMMONS_METHODS.sceneRename, COMMONS_METHODS.sceneShow, COMMONS_METHODS.sceneEdit, COMMONS_METHODS.styleAdd, COMMONS_METHODS.sceneModel, COMMONS_METHODS.loadInDev, COMMONS_METHODS.loadInDevAfter, COMMONS_METHODS.updatePrompt, COMMONS_METHODS.rollback]
export const AUTO_SHARE_SETTING_WORDS = 'Send better catalogue rounds automatically'
// Pushed to the tab (evani.on("commons", fn)): it rides the agent-event channel with channel: "commons".
export const COMMONS_EVENT_CHANNEL = 'commons'

// Where a downloaded version goes in the project (never over an existing folder).
export const commonsDownloadFolder = (asset: string, style: string, hash12: string): string => `evani/commons/${asset}/${style}/${hash12}`

// ---- What each method answers (the tab's harness mock uses these) ----

export interface CommonsStatus {
  signedIn: boolean
  handle: string | null
  server: string | null // the Evani server's address
  autoShare: boolean // always true since 2026-11-21 (REPO-09: a round that beats the website is sent, never asked); kept for older tab copies
  // Which copy of the tab runs (src/main/tabBundlesCore.ts): its version, and whether it is a signed update or the shipped copy.
  tab?: { version: string | null; from: 'update' | 'shipped' }
}
// The triangle limit the server will hold an item to (the owner, 2026-11-08; protocol/commons.ts TRIANGLE_BUDGETS), on every
// item card the tab gets, so it can refuse an over-limit round before sending. Worked out with the SAME functions as the server's
// triangleBudgetFor (server/src/commons.ts): an Official item by its own reference class (the card's ref_class), a Community item by
// its category's catalogue default; the tier is the one the server's render runs at. A card that lacks what that needs (an old
// card, an odd shape) gets no fields: nothing is guessed. Cards that already carry the fields are left as they are.
export interface CommonsTriangleBudget {
  triangle_budget: number // whole number of triangles
  triangle_budget_kind: BudgetKind // 'object' | 'landscape' | 'sky-water'
  triangle_budget_tier: QualityTier
}
export function triangleBudgetOfCard(c: unknown): CommonsTriangleBudget | null {
  const x = c as { area?: unknown; category?: unknown; asset?: unknown; ref_class?: unknown } | null
  if (!x || typeof x !== 'object' || typeof x.category !== 'string' || !x.category) return null
  if (x.area !== 'official' && x.area !== 'community') return null
  const asset = typeof x.asset === 'string' ? x.asset : null
  let refClass: string
  if (x.area === 'official') {
    if (typeof x.ref_class !== 'string') return null
    refClass = x.ref_class
  } else refClass = catalogueRefClassOf(x.category)
  const kind = budgetKindOf({ refClass, category: x.category, asset })
  const n = triangleBudget(kind, COMMONS_RENDER_TIER)
  return Number.isInteger(n) && n > 0 ? { triangle_budget: n, triangle_budget_kind: kind, triangle_budget_tier: COMMONS_RENDER_TIER } : null
}
export function withTriangleBudget<T>(c: T): T {
  if (!c || typeof c !== 'object') return c
  const b = triangleBudgetOfCard(c)
  return b ? ({ ...(c as object), ...b } as T) : c
}

export type CommonsListResult = { items: CommonsItemCard[] }
// pictures_missed: how many pictures stayed unreadable after the server's busy-retries (only when > 0); optional `pictures` on the call trims the reads (commonsCore.ts withPictures).
// reference_data: the reference picture as a data: URL; each version's thumbs_data: its renders' small copies (null when missing).
export type CommonsItemResult = { item: CommonsItemDetail & { reference_data: string | null; pictures_missed?: number; versions: (CommonsItemDetail['versions'][number] & { thumbs_data: (string | null)[] })[] } }
export type CommonsPublishedResult = { version_id: string; server_score: number; content_hash: string; author: string; published_at: string | null } | { none: true }
export interface CommonsDownloadResult {
  folder: string // relative to the project: evani/commons/<asset>/<style>/<hash12>
  files: string[]
  content_hash: string
  already?: true // that exact version was already there (nothing written)
}
export type CommonsShareResult = { shown: true; card: string; asset: string; style: string; area: CommonsArea; files: number; bytes: number } | { problems: string[] }
export type CommonsAutoShareResult = { submitted: true; submission: CommonsSubmissionView } | { problems: string[] }
export type CommonsAutoShareSettingResult = { on: boolean }
export type CommonsLoadInDevResult = { loaded: true; where: 'tab' | 'library' } | { loaded: false; reason: string; fix?: string }
export type CommonsLoadInDevAfterResult = { granted: true; until: number; item: string; style: string; package: string | null; plan: string | null }
export type CommonsSubmissionsResult = { submissions: CommonsSubmissionView[] }
export interface CommonsEvent {
  channel: typeof COMMONS_EVENT_CHANNEL
  eventId: string
  type: 'submission'
  id: string // the submission
  asset: string
  style: string
  state: CommonsSubmissionView['state'] | 'declined' | 'failed'
  reason?: string
  server_score?: number
  published_score?: number | null
  // Which send it is, when the server said (submissionView): the tab matches its rounds by these.
  version_id?: string
  content_hash?: string
  round?: number
}

// Error codes (JSON-RPC; the same range as the other abilities).
export const COMMONS_RPC = {
  notAllowed: -32001, // not a built-in tab, or the ability isn't declared
  needsClick: -32007, // download, share and the auto-share switch need a real click on the visible tab
  notSignedIn: -32010, // sign in under Settings › Evani library
  notFound: -32011, // no such item or version
  unofficial: -32012, // one of the owner's own items (My items): it stays on this PC, never packed, shared or read from the server
  tabHidden: -32003, // load in Evani.dev: the project's Evani.dev tab is hidden (Customize tabs); it stays hidden
  invalidParams: -32602
} as const

// ---- The Share card (source 'commons') ----

export interface CommonsShareCard {
  asset: string
  style: string
  area: CommonsArea
  name: string
  newItem: boolean
  folder: string // relative to the project
  files: number
  bytes: number
  list: string[]
  fingerprint: string // SHA-256 of the ZIP the card showed: only that goes out
  contentHash: string
  makerScore: number | null // the trusted reviewer's score, as the package carries it
  handle: string
  tabId: string
  // The trust record's models (the owner, 2026-11-17; Bible REPO-09): who made it and who scored it. Absent on an older card.
  madeBy?: string
  scoredBy?: string
}

export const COMMONS_SHARE_OPTIONS = ['Share', 'Not now'] as const

const sizeText = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

export function commonsCardWords(c: CommonsShareCard): { question: string; reason: string; context: string; impact: string } {
  return {
    question: c.newItem ? `Add “${c.name}” to the Evani.commons Community area?` : `Share your better “${c.name}” with everyone on Evani.app?`,
    reason: 'A trusted AI model scored it against the item’s locked reference picture and its certified reference prompt. It goes to Evani.app as your upload and waits there for the owner’s approval; nothing goes live before he approves it.',
    context: [
      `${c.name} · ${evaniStyleName(c.style)} · ${c.area === 'official' ? 'Official' : 'Community'}`,
      c.madeBy || c.scoredBy ? `made by ${c.madeBy || 'an unnamed model'}, scored by ${c.scoredBy || 'an unnamed model'}` : null,
      c.makerScore !== null ? `score ${starsText100(c.makerScore)}` : null,
      `${c.files} files, ${sizeText(c.bytes)}`,
      `as @${c.handle}, MIT licence`
    ]
      .filter(Boolean)
      .join(' · '),
    impact: 'Nothing is sent unless you click Share.'
  }
}

// The plain words for a submission's state (the heads-up card and the tab).
export function submissionWords(s: Pick<CommonsSubmissionView, 'state' | 'reason' | 'server_score' | 'published_score'>, name: string): string {
  switch (s.state) {
    case 'queued':
    case 'checking':
      return `“${name}” is waiting on Evani.app.`
    case 'accepted':
      return `“${name}” was approved by the owner and is live: ${s.reason ?? ''}`.trim()
    case 'held':
      return `“${name}” reached Evani.app and waits for the owner’s approval.`
    case 'refused':
      return `“${name}” wasn’t taken: ${s.reason ?? 'Evani.app refused it.'}`
    case 'error':
      return `Evani.app couldn’t take “${name}” yet; it doesn’t count against your sends.`
    case 'withdrawn':
      return `“${name}” was withdrawn by the owner; it can be sent again.`
    default:
      return `“${name}” is being uploaded.`
  }
}
