// Settings > Evani library: what the window and the main process say to each
// other (src/main/evaniPlatform.ts, evaniPlatformCore.ts). Plain fields only:
// the window never gets a token, the device key, a signature or a signed
// download/upload link. Every answer is { ok: true, ... } or { ok: false, error }.

import type { EvaniPreviewCard } from './evaniPreview'
import { originWords, type Origin, type OriginInput } from '../../platform/protocol/origin'
import { kindTitleOf, kindWordOf, type AssetType, type PlaygroundForm } from '../../platform/protocol/catalog'

export type { Origin, OriginInput }

// Two kinds only: a biome (shown as a playground: PLAYGROUND_DEFINITION in platform/protocol/catalog.ts, with its engines,
// HUD and code inside, listed under "includes"; TOOL-05) or an asset (a model). Only those are published
// now; older engine and Code Pack assets still load. Older items said 'engine' or 'package': they
// are read as an asset of that sort (catalog.ts readKind), and their install
// folders (evani/engines, evani/packages) stay where they are.
export type EvaniItemKind = 'biome' | 'asset'
export type EvaniAssetType = AssetType // 'engine' | 'codepack' | 'model' | 'texture' | 'sound' | 'image'
export type EvaniVisibility = 'public' | 'private'

// The channels the window may use (the preload bridge exposes exactly these).
export const EVANI_CHANNELS = {
  status: 'evaniPlatform:status',
  setServer: 'evaniPlatform:setServer',
  signIn: 'evaniPlatform:signIn',
  cancelSignIn: 'evaniPlatform:cancelSignIn',
  signOut: 'evaniPlatform:signOut',
  myItems: 'evaniPlatform:myItems',
  library: 'evaniPlatform:library',
  download: 'evaniPlatform:download',
  fork: 'evaniPlatform:fork',
  gate: 'evaniPlatform:gate',
  // The Evani account (Settings › Evani account, EvaniAccountSettings.tsx):
  openWebsite: 'evaniPlatform:openWebsite', // open evani.app in the normal browser, signed in (one-time link)
  linkView: 'evaniPlatform:linkView', // the website's "Open in Evani.App" card (EvaniLinkAsk.tsx), or null
  linkAnswer: 'evaniPlatform:linkAnswer' // its Sign in / Not now
} as const

// The website's "Open in Evani.App" card (src/main/evaniAccountLinkCore.ts). The one-time
// code never reaches the window: only the account it is for and what to ask.
//   ask: not signed in here: "Sign in as @handle?"   already: signed in as @handle
//   other: signed in as another account (signedInAs)  working, failed (error)
export interface EvaniLinkAsk {
  id: string
  handle: string
  state: 'ask' | 'already' | 'other' | 'working' | 'failed'
  signedInAs?: string
  error?: string
}

// Main -> window: this computer's Evani sign-in changed (signed in, signed out, or
// the server ended it). The window asks EVANI_CHANNELS.gate again.
export const EVANI_CHANGED = 'evaniPlatform:changed'

// The account gate (AccountGate.tsx): Evani.App is only usable while this
// computer is signed in to an Evani account. Read from the saved sign-in only (no
// network), so it answers at once and offline: a saved sign-in keeps the app open
// until you sign out or the server says this computer was disconnected.
export interface EvaniGate {
  ok: true
  required: boolean // false only in a headless test copy (VIBEDECK_HEADLESS / --smoke-test) without EVANI_ACCOUNT_GATE=on
  signedIn: boolean
  handle?: string
  displayName?: string
  signingIn: boolean
  encryption: boolean
  endedBy?: 'server' // the last sign-in was ended by the server (disconnected, revoked or run out), not by you
  // Why, from the server's own answer (evaniPlatformCore.ts SessionEndWhy); the gate says it in plain words.
  endedWhy?: 'refresh-reuse' | 'revoked-session' | 'disconnected' | 'website-signed-out' | 'signed-out' | 'expired-session' | 'bad-session' | 'device-mismatch'
}

export type EvaniFail = { ok: false; error: string }

export interface EvaniStatus {
  ok: true
  signedIn: boolean
  handle?: string
  displayName?: string
  serverUrl: string
  server: 'ok' | 'unreachable' | 'unknown'
  signingIn: boolean
  encryption: boolean // false: this computer can't encrypt the sign-in, so it isn't kept
  licences: { id: string; name: string; summary: string }[] // the licences an upload can use
  devFields?: boolean // show developer-only fields (the server address): a source or self-built copy only (shared/evaniAccount.ts)
}

// The signed-in user's own numbers and how far they are from a crown (the server counts them:
// platform/server/src/crowns.ts; the thresholds are in platform/protocol/crowns.ts).
export interface EvaniStanding {
  uploads: number // versions they have published, in all
  downloads: number // times other people downloaded their items
  trustedItems: number
  uploadsThisMonth: number // in the last `windowDays` days (uploads only; downloads never count)
  crown: boolean // earned
  owner: boolean // the owner of Evani
  needTrusted: number
  needUploads: number
  moreTrusted: number
  moreUploads: number
  windowDays: number
  words: string // the progress in plain words
}

export interface EvaniItem {
  id: string
  kind: EvaniItemKind
  assetType?: EvaniAssetType // an asset's sort, when the server says it
  freeRoam?: true // a playground that supports Free roam (older ones never said, so they show no Free roam button)
  form?: 'scene' // a playground in its Scene form (a free-fly view of a place, listed under Scenes; REPO-09). None: a game example
  title: string
  summary: string
  creator: { handle: string }
  licence: { id: string; name: string }
  latestVersion: number | null // the NEWEST version (the next one is latestVersion + 1)
  liveVersion?: number // the version people see (the owner can move it back); none from an older server: live = newest
  size?: number // the latest version's packed size in bytes, when the server says it
  downloads: number
  forks: number
  imageUrl?: string // its preview picture on the library server (public), when it has one
  visibility?: EvaniVisibility // own items only
  listed?: boolean // own items only
  forkOf?: { title?: string; creatorHandle: string }
  branchOf?: EvaniBranch // a branch of another item (Ladder with Links)
  hold?: EvaniHoldReason[] // own items only: why it isn't listed (fix these, then publish a new version)
  origin?: Origin // whose work it is: own, or someone else's MIT work with the original link and author (none: own)
}

// A branch: one parent (its library link, id, @handle/slug or name, or its title
// once known) and the kind of branch, "style" or "variant".
export type EvaniBranchKind = 'style' | 'variant'
export interface EvaniBranch {
  of: string // what was given (or the parent's id, from the server)
  title?: string // the parent's name, when known
  kind: EvaniBranchKind
}

// One reason an own item stays out of the library, in plain words.
export interface EvaniHoldReason {
  message: string
  fix: string
}

// What an upload says about itself (Evani.App writes it into the bundle as
// evani.json). The kind is worked out from the files (the upload rulebook,
// platform/protocol/uploadRules.ts); a kind given here must match them.
// One part an item is built from: a name or library link, and what it does in this item.
export interface EvaniUse {
  ref: string
  role?: string // "the water" (80 characters at most)
}

// One part a biome carries inside its own folder ("includes" in evani.json): its engines, HUD, Code Packs, models.
export interface EvaniInclude {
  name: string // "Ocean Engine"
  type: string // engine, hud, codepack, model, texture, sound, image or other
  path?: string // the folder or file inside the biome: "engine/"
  role?: string // "the water"
}

export interface EvaniUploadMeta {
  kind?: EvaniItemKind
  form?: 'scene' // a playground in its Scene form ("kind": "scene"); left out: what the files say, else a game example
  assetType?: EvaniAssetType // an asset's sort: only "model" can be published now (worked out from the files when left out)
  size?: string // old: a playground's world size. Still accepted if sent, then ignored (a playground has no size, only a 40 MB limit on its files)
  title: string
  tagline?: string
  description?: string
  licenceId: string
  tags?: string[]
  credits?: string[]
  origin?: OriginInput // "Your own work, or someone else's MIT work?" and, for someone else's, the original link and author
  uses?: (string | EvaniUse)[] // separate model assets from the library it uses, by name or library link, each with an optional role
  includes?: (string | EvaniInclude)[] // a biome: what it carries inside its own folder ("Ocean Engine (engine) — the water, in engine/")
  branch?: { of: string; kind: EvaniBranchKind } // a new item only: a branch of that item (a new version keeps its branch)
  rightsConfirmed?: boolean // assets: the user made it or may share it (their Publish click confirms it)
  visibility: EvaniVisibility
  itemId?: string // a new version of this own item instead of a new item
  switchLicence?: boolean // with itemId: move the item to licenceId first (an older item leaving a retired licence)
}

export interface EvaniUploadDone {
  ok: true
  item: EvaniItem
  version: number
  files: number
  bytes: number
  skipped: number // files left out (hidden folders, node_modules, .env files)
  kind: EvaniItemKind // what the files are
  assetType?: EvaniAssetType
  form?: 'scene' // a playground in its Scene form
  warnings: EvaniHoldReason[] // why it stays unlisted until a new version fixes them
}

export interface EvaniDownloadDone {
  ok: true
  title: string
  kind: EvaniItemKind
  assetType?: EvaniAssetType
  version: number
  files: number
  folder: string // where it went, inside the project
}

export type EvaniResult<T> = T | EvaniFail

// ---- Claude's library tools (src/main/evaniToolsCore.ts) ----
// evani_publish / evani_publish_version never upload: they put this card in the
// project's chat, and only the user's own Publish click uploads exactly what it
// showed (the fingerprint). Plain fields only: never a token or a signed link.

export interface EvaniPublishCard {
  title: string
  kind: EvaniItemKind // detected from the files
  form?: 'scene' // a playground in its Scene form (the card says "Scene")
  kindBecause?: string // why: "it runs every frame (step(dt) in debris.ts) and simulates (gravity)"
  kindReason?: string // Claude's one-line reason for its pick, when it gave one
  assetType?: EvaniAssetType // an asset's sort: an engine, a Code Pack, models, textures, sounds or pictures
  runs?: 'browser' | 'install' // a biome: plays in a web page (its demo) or needs installing (its video)
  demo?: string // a browser biome: the page that starts it
  video?: string // an install-based biome: the video of it running
  tagline?: string
  description?: string
  tags?: string[]
  credits?: string[]
  origin?: Origin // the answer to "Your own work, or someone else's MIT work?", checked
  uses?: EvaniUse[] // the separate library models it uses, each with an optional role ("Stone Castle — the keep")
  includes?: EvaniInclude[] // a biome: what it carries inside its own folder, as the check read it
  branch?: EvaniBranch & { kept?: boolean } // "Branch of <parent> (style)"; kept: a new version, which keeps its branch
  warnings?: EvaniHoldReason[] // it would stay unlisted until these are fixed
  visibility: EvaniVisibility
  licence: { id: string; name: string }
  licenceWas?: string // a new version moving an older item off a retired licence: its old licence's name
  handle: string // the account it goes out as
  folder: string // inside the project, relative ('.' is the project folder itself)
  files: number
  bytes: number // the files' total size
  list: string[] // the first EVANI_CARD_FILES files, for the card's Details
  skipped: number // left out: hidden folders, node_modules, .env files
  itemId?: string // a new version of this own item
  version?: number // the version it becomes
  fingerprint: string // the files as shown: a click uploads only these
  preview?: EvaniPreviewCard // what the user can look at first (the card's Preview): a local demo page, or the picture and README
  build?: EvaniGameBuild // raised by the Evani.dev tab's Publish button: what the game's build said (docs/one-click-publish.md)
}

// ---- One-click publish of an Evani.Dev game (docs/one-click-publish.md) ----
// What `cargo xtask publish <game>` said about the build, read from its summary.json
// (src/main/evaniDevPublishCore.ts), for the card's lines. Plain fields only.

export interface EvaniGameChange {
  path: string
  status: 'new' | 'changed' | 'removed'
}

export interface EvaniGameBuild {
  game: string // "kart-racer" (apps/<game> in the engine)
  title?: string // the game's own name, as its page says
  blocked: boolean // a check failed or it is over the limit: the card has no Publish button
  failed: { detail: string; fix: string }[] // each failed check, with its fix
  changes: {
    against: number | null // the version recorded as live in the game project (null: none yet)
    added: number
    changed: number
    removed: number
    same: number
    files: EvaniGameChange[] // the first EVANI_GAME_FILES files that differ
    more: number // how many more differ
    firstTime: boolean // nothing is recorded as live yet, so every file counts as new
  }
  size: { bytes: number; cap: number; download: number; redownload: number } // whole folder (what the limit counts), what a player's browser fetches (compressed), and what a returning player fetches again
  suggested: number | null // the version number the game project expects next (null: none recorded)
  versionNote?: string // set when the library's number differs from the project's
  previewUrl?: string // a local preview address the build gave, if any
}

export const EVANI_NOT_READY_LINE = 'Not ready yet.'
export const EVANI_GAME_FILES = 8
export const EVANI_SIZE_WARN_SHARE = 0.9 // over 90% of the limit: a plain warning
export const EVANI_VERSION_DIFFERS = 'The library has a different version number than your project; the library’s is used.'

export type EvaniBuildTone = 'ok' | 'warn' | 'block'
export interface EvaniBuildLine {
  text: string
  tone: EvaniBuildTone
  fix?: string // a failed check's fix, shown under it as "Fix: …"
}

const MB = 1024 * 1024
const mbText = (n: number): string => `${(n / MB).toFixed(n >= 10 * MB ? 0 : 1).replace(/\.0$/, '')} MB`
const CHANGE_WORD: Record<EvaniGameChange['status'], string> = { new: 'New', changed: 'Changed', removed: 'Removed' }

// The card's lines for a game build, in plain words: ready or not (each failed check and its fix),
// what changed since the live version, and the size against the 40 MB limit.
export function evaniGameBuildLines(b: EvaniGameBuild, version?: number): EvaniBuildLine[] {
  const out: EvaniBuildLine[] = []
  const over = b.size.bytes > b.size.cap
  if (!b.blocked) {
    out.push({ text: version ? `Ready to publish as version ${version}.` : 'Ready to publish.', tone: 'ok' })
    if (b.versionNote) out.push({ text: b.versionNote, tone: 'warn' })
  } else {
    out.push({ text: EVANI_NOT_READY_LINE, tone: 'block' })
    for (const f of b.failed) out.push({ text: f.detail, tone: 'block', ...(f.fix ? { fix: f.fix } : {}) })
    if (over && !b.failed.length) out.push({ text: `It is over the ${mbText(b.size.cap)} limit.`, tone: 'block', fix: 'Make the game smaller (fewer or smaller files), then press Publish again.' })
  }
  const c = b.changes
  if (c.firstTime) out.push({ text: 'Nothing is recorded as live yet, so every file counts as new.', tone: 'ok' })
  else out.push({ text: `${c.added} new, ${c.changed} changed, ${c.removed} removed, ${c.same} the same since v${c.against}.`, tone: 'ok' })
  for (const f of c.files) out.push({ text: `${CHANGE_WORD[f.status]}: ${f.path}`, tone: 'ok' })
  if (c.more > 0) out.push({ text: `… and ${c.more} more.`, tone: 'ok' })
  const share = b.size.cap > 0 ? b.size.bytes / b.size.cap : 0
  out.push({
    text: `Whole game: ${mbText(b.size.bytes)} of the ${mbText(b.size.cap)} limit.${over ? ' Too big to publish.' : share > EVANI_SIZE_WARN_SHARE ? ' Close to the limit.' : ''}`,
    tone: over ? 'block' : share > EVANI_SIZE_WARN_SHARE ? 'warn' : 'ok'
  })
  out.push({ text: `Download size for players: about ${sizeText(b.size.download)}${c.firstTime ? '' : `; for players who played before, about ${sizeText(b.size.redownload)} again`}.`, tone: 'ok' })
  return out
}

// One short line for the card's notification and its heads-up: "Ready as version 6, 1.2 MB of 40 MB."
export function evaniGameBuildFact(b: EvaniGameBuild, version?: number): string {
  const size = `${mbText(b.size.bytes)} of ${mbText(b.size.cap)}`
  if (b.blocked) return `Not ready yet: ${b.failed.length ? `${b.failed.length} thing${b.failed.length === 1 ? '' : 's'} to fix` : 'too big'} (${size}).`
  return `Ready${version ? ` as version ${version}` : ''}, ${size}.`
}

// The library list's version: "v7" (the newest is live), "newest v7, live v5" (the owner moved it back),
// "no version yet". An older server says no live version: live = newest.
export function evaniVersionWords(i: Pick<EvaniItem, 'latestVersion' | 'liveVersion'>): string {
  if (!i.latestVersion) return 'no version yet'
  const live = i.liveVersion ?? i.latestVersion
  return live === i.latestVersion ? `v${i.latestVersion}` : `newest v${i.latestVersion}, live v${live}`
}

export const EVANI_PUBLISH_OPTIONS = ['Publish', 'Not now'] as const
export const EVANI_CARD_FILES = 40

const sizeText = (n: number): string =>
  n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`

// The kind as people read it in a sentence, without "a": "biome", "engine asset",
// "Code Pack asset", "model asset", "asset". Old stored kinds ('engine', 'package') read safely.
// A playground in its Scene form (form 'scene') reads "scene".
export const evaniKindWord = (kind: unknown, assetType?: unknown, form?: PlaygroundForm): string => kindWordOf(kind, assetType, form).replace(/^an? /, '')
// As a title: "Playground", "Scene", "Asset · Engine", "Asset · Code Pack", "Asset".
export const evaniKindTitle = (kind: unknown, assetType?: unknown, form?: PlaygroundForm): string => kindTitleOf(kind, assetType, form)

// The card's question: 'Publish "Trail Kit" to the Evani library?' No version number on the face:
// the exact version is in the card's facts (Details) and on the desktop card's own list.
export function evaniPublishQuestion(c: Pick<EvaniPublishCard, 'title' | 'version' | 'itemId'> & { build?: EvaniGameBuild }): string {
  if (c.build?.blocked) return `${c.itemId ? `The new version of "${c.title}"` : `"${c.title}"`} isn’t ready to publish yet.`
  return c.itemId ? `Publish a new version of "${c.title}" to the Evani library?` : `Publish "${c.title}" to the Evani library?`
}

// The card's plain face line: 'Public, as @chris. Branch of "Stone Castle" (style). Your own work. Ready to publish.'
// No licence, file count, size or version: those stay in evaniPublishFacts, under Details.
export function evaniPublishFace(c: Pick<EvaniPublishCard, 'visibility' | 'handle'> & { branch?: EvaniBranch; origin?: Origin; build?: EvaniGameBuild }): string {
  const who = c.visibility === 'private' ? 'Private (only you)' : 'Public'
  const branch = c.branch?.of ? ` Branch of ${c.branch.title ? `"${c.branch.title}"` : 'another library item'} (${c.branch.kind === 'variant' ? 'variant' : 'style'}).` : ''
  const whose = c.origin ? ` ${originWords(c.origin)}.` : ''
  const n = c.build?.failed.length ?? 0
  const build = !c.build ? '' : c.build.blocked ? ` Not ready yet: ${n ? `${n} thing${n === 1 ? '' : 's'} to fix` : 'too big'}.` : ' Ready to publish.'
  return `${who}, as @${c.handle}.${branch}${whose}${build}`
}

// 'Branch of "Stone Castle" (style)'
export const evaniBranchLine = (b: EvaniBranch): string => `Branch of ${b.title ? `"${b.title}"` : b.of} (${b.kind === 'variant' ? 'variant' : 'style'})`

// 'Public, MIT licence, 12 files (1.2 MB), as @handle.' (and 'Branch of "Stone Castle" (style).' when it is one)
export function evaniPublishFacts(c: Pick<EvaniPublishCard, 'visibility' | 'licence' | 'files' | 'bytes' | 'handle'> & { licenceWas?: string; branch?: EvaniBranch; origin?: Origin; build?: EvaniGameBuild; version?: number }): string {
  const who = c.visibility === 'private' ? 'Private (only you)' : 'Public'
  const branch = c.branch?.of ? ` ${evaniBranchLine(c.branch)}.` : ''
  const whose = c.origin ? ` ${originWords(c.origin)}.` : ''
  const build = c.build ? ` ${evaniGameBuildFact(c.build, c.version)}` : ''
  return `${who}, ${c.licence.name} licence${c.licenceWas ? ` (was ${c.licenceWas})` : ''}, ${c.files} file${c.files === 1 ? '' : 's'} (${sizeText(c.bytes)}), as @${c.handle}.${branch}${whose}${build}`
}

export const evaniSizeText = sizeText
