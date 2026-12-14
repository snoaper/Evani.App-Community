// Claude's Evani library tools (evani_status, evani_search, evani_list_assets, evani_my_items,
// evani_download, evani_fork, evani_publish_check, evani_publish, evani_publish_version), for each
// project's in-process `vibedeck` MCP server (evaniTool.ts; wired up in
// evaniPlatform.ts). Electron-free, so tests drive it against the real server
// in-process (tests/evaniTools.test.mjs).
//
//   - Inside Evani.App only: no network port, no other MCP client. The tools act
//     for the account signed in under Settings › Evani library, with the same
//     client as that page (evaniPlatformCore.ts); signed out, they say so plainly.
//   - Downloads and forks go into the calling session's own project only
//     (<project>/evani/<kind>s/<name>); there is no destination to choose.
//   - Every upload follows the Evani upload rulebook (platform/protocol/uploadRules.ts,
//     checked again by the server): the kind is worked out from the files, blocks
//     refuse it, warnings let it go in unlisted. evani_publish_check is the dry run;
//     the user's "Evani upload" template (uploadGuide.ts) can be passed whole.
//   - Publishing is always the user's decision: evani_publish and
//     evani_publish_version check the folder (inside this project, the rulebook
//     first), then raise a card (source 'evani'):
//     Publish / Not now. Only the user's own click uploads, and only the files the
//     card showed (a fingerprint); the outcome reaches the agent as a message.
//     The one exception is the user's own switch (ASK-25): on Bypass permissions with
//     "Even on Bypass, ask before: Publishing something live" off, the checked folder
//     uploads straight away (bypassSkips), the owner gets the usual "is in the Evani
//     library now" note, and the outcome is the tool's answer.
//   - No tool input or output ever holds a token, key, signature or signed link:
//     every answer is built from plain fields and passed through scrubText.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { ASSET_TYPE_NAMES, ASSET_TYPES, DEFAULT_LICENCE, isOpenLicence, KIND_NAMES, licenceById, OPEN_LICENCE_CHOICES, OPEN_LICENCES, OPEN_PROMISE, parseAssetType, PLAYGROUND_DEFINITION, PLAYGROUND_MAX_TOTAL_MB, readKind, readOneKind, type AssetType, type ItemKind } from '../../platform/protocol/harnessProtocol'
import { SCENE_DEFINITION, type PlaygroundForm } from '../../platform/protocol/catalog'
import { closedKindMessage, ENGINE_RUNTIME_NOTE, isHudWord, isPublishable, kindWordOf, ONLY_BIOMES_AND_MODELS, ONLY_BIOMES_AND_MODELS_FIX } from '../../platform/protocol/catalog'
import { licenceFromText, parseUploadTemplate, type TemplateFields } from '../../platform/protocol/uploadGuide'
import { publicName } from '../../platform/protocol/publicName'
import { checkOrigin, ORIGIN_QUESTION, originWords, readOrigin, RIGHTS_LINE, type Origin, type OriginInput } from '../../platform/protocol/origin'
import { includeLine, KINDS_IN_BRIEF, KINDS_SHORT, kindLabel, problemLines, type UploadReport } from '../../platform/protocol/uploadRules'
import { parseUseRef } from '../../platform/protocol/stages'
import { cleanItem, collectFiles, planUpload, PlatformError, scrubText, uploadDetails, type EvaniPlatformClient, type PackedFile, type UploadPlan } from './evaniPlatformCore'
import type { RaiseInput } from './askUserCore'
import type { AskRequest } from '../shared/askUser'
import { pickPreviewTarget, previewToolLine, type EvaniPreviewInfo } from '../shared/evaniPreview'
import { isVisibleText } from '../shared/cardContract'
import { cardPreview, filesPreview, manifestOf, type PreviewServers } from './evaniPreviewCore'
import {
  EVANI_CARD_FILES,
  EVANI_PUBLISH_OPTIONS,
  evaniBranchLine,
  evaniKindWord,
  evaniPublishFace,
  evaniPublishFacts,
  evaniPublishQuestion,
  evaniSizeText,
  EVANI_VERSION_DIFFERS,
  type EvaniGameBuild,
  type EvaniBranch,
  type EvaniInclude,
  type EvaniItem,
  type EvaniItemKind,
  type EvaniPublishCard,
  type EvaniUploadMeta,
  type EvaniUse,
  type EvaniVisibility
} from '../shared/evaniPlatform'

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

// ---- Names, descriptions and inputs ----

export const EVANI_TOOL_NAMES = {
  status: 'evani_status',
  search: 'evani_search',
  list: 'evani_list_assets',
  mine: 'evani_my_items',
  download: 'evani_download',
  fork: 'evani_fork',
  check: 'evani_publish_check',
  publish: 'evani_publish',
  version: 'evani_publish_version'
} as const

const full = (name: string) => `mcp__vibedeck__${name}`
export const EVANI_TOOL_FULL_NAMES = Object.values(EVANI_TOOL_NAMES).map(full)
// Allowed without a permission prompt: they only read, or only show the user a card.
// evani_download and evani_fork write into the project (and fork adds an item to the
// user's library), so they go through the project's normal permission step.
export const EVANI_TOOL_ALLOWED = [
  EVANI_TOOL_NAMES.status,
  EVANI_TOOL_NAMES.search,
  EVANI_TOOL_NAMES.list,
  EVANI_TOOL_NAMES.mine,
  EVANI_TOOL_NAMES.check,
  EVANI_TOOL_NAMES.publish,
  EVANI_TOOL_NAMES.version
].map(full)

// The rulebook in a few lines (platform/protocol/uploadRules.ts has the full spec).
export const UPLOAD_RULES_SUMMARY =
  `The Evani upload rules (the server checks them again). ${KINDS_IN_BRIEF} Pick the kind by that rule and pass it as kind (playground, scene for a place to fly around, or asset for a model or model pack) with a one-line kind_reason; the check reads the files to confirm it ` +
  '(a world file or a page that builds a world is a playground; models, with their own textures and sounds, a model asset; package.json never decides). Code on its own (an engine, a Code Pack, a HUD) and loose textures, sounds or pictures are refused: ' +
  'put them inside the playground that uses them and list them under its includes ({"name", "type", "path", "role"}). When the check says it needs the uploader’s choice, or you are unsure, ask the user which it is. When the check says a folder mixes kinds, split it as it says ' +
  '(each part its own folder and item). Every item needs a name, ' +
  `a one-line tagline, a description of 80+ characters, 2 to 8 tags, an open licence (${OPEN_LICENCE_CHOICES}; MIT by default) with a matching LICENSE file, a README and preview.png at the top ` +
  'of the folder (512 px or more, square or 16:9). Refused: secrets (.env, keys, tokens), programs, archives, links, placeholder text, files a ' +
  'world or model points to that are missing, copies of existing items. Library items are MIT, so every upload answers one question the user must be asked, never guessed: ' +
  `"${ORIGIN_QUESTION}" Someone else's MIT work also needs the original source link and the original author's name. ` +
  'Warnings let it publish but keep it unlisted until a new version fixes them.'

// The standing rule for the orchestrator and every worker (also in the shared prompt text, orchestrator.ts).
import { PREVIEW_RULE } from '../shared/bible/tools' // words: the Evani Bible
export { PREVIEW_RULE }

import { EVANI_PROMPT_NOTE } from '../shared/bible/tools' // words: the Evani Bible
export { EVANI_PROMPT_NOTE }

const SIGN_IN_RULE = 'Never ask the user for a password or token.'
export const NOT_SIGNED_IN =
  'Not signed in to the Evani library. Ask the user to sign in under Settings › Evani library (it opens their browser), then try again. ' + SIGN_IN_RULE

export const STATUS_DESCRIPTION =
  'Whether Evani.App is signed in to the Evani library (Settings › Evani library), and as which @handle. The other evani_* tools act for that ' +
  'account only. If not signed in, ask the user to sign in there. ' + SIGN_IN_RULE

export const SEARCH_DESCRIPTION =
  'Search the Evani library (playgrounds, which carry their engines, HUD and code inside: game examples, and scenes to fly around; and model assets, published by the user and others; a few older engine and Code Pack items too). Use it before building something reusable that may ' +
  'already exist. Returns item summaries with their ids, creators, licences and versions.'

export const LIST_DESCRIPTION =
  'List what is in the Evani library (the same items the Website tab shows), a page at a time: each item’s kind, file size, licence, creator and id. ' +
  `Filter by kind (playground for game examples, scene, or asset) and asset_type (${ASSET_TYPES.join(', ')}) and optionally by words; pass the cursor from the last answer to get the next page. ` +
  'evani_download then installs one into this project.'

export const MINE_DESCRIPTION = "The signed-in user's own Evani library items (public and private), with ids, versions and licences."

export const DOWNLOAD_DESCRIPTION =
  'Download an Evani library item and install it into this project (always this project: <project>/evani/biomes/<name> or evani/assets/<name>, ' +
  'a new folder each time, nothing overwritten). Returns where it went. Keep the item’s credit line.'

export const FORK_DESCRIPTION =
  'Fork an Evani library item: a copy in the user’s own library that credits the original creator (private unless you say otherwise), ' +
  'then installed into this project like evani_download. Only items whose licence allows forks.'

export const PUBLISH_DESCRIPTION =
  'Offer to publish a folder of this project to the Evani library as a new item. It never uploads by itself: Evani.App checks the folder ' +
  '(inside this project only; hidden folders, node_modules and .env files are left out) against the upload rules, refuses it if anything ' +
  'blocks, and otherwise shows the user a card with what would go out (name, detected kind, public or private, licence, files, account), with ' +
  'Publish and Not now, and a Preview button to look at it first (a demo page opens in the Browser tab from a local address that this tool gives you: repeat it ' +
  'in your reply; otherwise the card shows its preview picture and README). Only the user’s click uploads (it also confirms they may share it); their choice reaches you later as a message. Don’t ' +
  'wait for it, don’t ask again, and never upload any other way. Pass the user’s "Evani upload" block as template, or the fields one by one ' +
  `(fields you pass win over the template). The licence is MIT unless the user chose CC0, CC BY 4.0 or Apache-2.0. ${OPEN_PROMISE} ${ENGINE_RUNTIME_NOTE} ` +
  `A playground can be up to ${PLAYGROUND_MAX_TOTAL_MB} MB in total (all its files, uncompressed); a bigger one is refused, so shrink textures or models, or remove unused files. There is no world size to give. ` +
  'A playground must also support Free roam and say so: "freeRoam": true in its evani.json (Evani.Dev games: free_roam = true under [playground] in evani.toml); without it the check refuses it. ' +
  `Pick kind "scene" (not "playground") when it is a place to fly around rather than a game example: ${SCENE_DEFINITION}. A scene is a playground listed under Scenes; it says "kind": "scene" in evani.json (Evani.Dev games: form = "scene" under [playground] in evani.toml), runs in a web page with the Evani loading screen (never video-only or install-only) and needs "freeRoam": true. ` +
  'Run evani_publish_check first and fix what it lists. ' +
  'Blocks from the Evani.commons tab (models, materials, mixes and the rest of its Tree) aren’t published here: they go through Evani.commons (see TOOL-05). ' + UPLOAD_RULES_SUMMARY

export const CHECK_DESCRIPTION =
  'Check a folder of this project against the Evani upload rules without publishing anything: what kind it is (and why), the checklist, ' +
  'what blocks it (with how to fix each) and the warnings that would keep it unlisted. Takes the same fields as evani_publish (or the user’s ' +
  '"Evani upload" block as template); with item_id, it checks a new version of that own item. ' +
  `A playground over ${PLAYGROUND_MAX_TOTAL_MB} MB in total (all its files, uncompressed) is refused, with its actual size. ` +
  'Fix what it lists, check again, then publish.'

export const VERSION_DESCRIPTION =
  'Offer to publish a folder of this project as a new version of one of the user’s own Evani library items (evani_my_items lists them). ' +
  'Its name and licence stay; the folder must still be the same kind and pass the upload rules (tagline, description and tags default to the ' +
  `item’s own; pass new ones to change them). An older item with a licence Evani no longer offers must switch: pass licence (${OPEN_LICENCE_CHOICES}). ` +
  `A new version of a playground is held to the same limit: up to ${PLAYGROUND_MAX_TOTAL_MB} MB in total. ` +
  'A new version that fixes the warnings gets the item listed again. Like evani_publish, it only ' +
  'shows the user a card (with a Preview button, and a local preview address in the answer to repeat in your reply); only their Publish click uploads.'

// Two kinds; the old words ("engine", "package", "code pack", "codepack") are read as an asset of that sort
// (still found in the library for older items, never published any more).
const kindEnum = z.string().max(20).describe('playground (a game example), scene (a place to fly around) or asset (a model asset)')
const assetTypeArg = z
  .string()
  .max(20)
  .optional()
  .describe(`An asset's sort: ${ASSET_TYPES.join(', ')}. Only model assets can be published; the other sorts are older items, found in the library but taking nothing new (engines, Code Packs and HUDs go inside the playground that uses them)`)
const licenceArg = z
  .string()
  .max(60)
  .optional()
  .describe(`The licence (default MIT): ${OPEN_LICENCES.map((l) => `${l.id} (${l.summary})`).join('; ')}`)
const itemId = z.string().min(1).max(64).describe('The item id, as evani_search or evani_my_items shows it')

export const statusShape = {}
export const searchShape = {
  query: z.string().max(100).optional().describe('Words to look for, e.g. "forest playground"; leave out to list recent items'),
  kind: kindEnum.optional().describe('Only playgrounds (game examples), only scenes or only assets'),
  asset_type: assetTypeArg.describe(`Only assets of this sort: ${ASSET_TYPES.join(', ')}`)
}
export const listShape = {
  kind: kindEnum.optional().describe('Only playgrounds (game examples), only scenes or only assets; leave out for everything'),
  asset_type: assetTypeArg.describe(`Only assets of this sort: ${ASSET_TYPES.join(', ')}`),
  query: z.string().max(100).optional().describe('Words to look for; leave out to list everything'),
  page_size: z.number().int().min(1).max(60).optional().describe('How many per page (1 to 60, default 20)'),
  cursor: z.string().max(200).optional().describe('Where the next page starts, as the last answer said')
}
export const mineShape = {}
export const downloadShape = {
  item_id: itemId,
  version: z.number().int().positive().optional().describe('A particular version; default: the latest')
}
export const forkShape = {
  item_id: itemId,
  title: z.string().max(100).optional().describe('A title for the fork; default: the original’s'),
  visibility: z.enum(['public', 'private']).optional().describe('Default: private')
}
const tagsArg = z
  .union([z.array(z.string().max(40)).max(20), z.string().max(400)])
  .optional()
  .describe('2 to 8 words people would search for, e.g. ["forest", "trees"] (or one comma-separated string)')
const creditsArg = z
  .union([z.array(z.string().max(120)).max(20), z.string().max(1000)])
  .optional()
  .describe('Anyone else to credit (optional)')
const sizeArg = z
  .string()
  .max(60)
  .optional()
  .describe('Old and no longer needed: a playground has no world size. Accepted if sent, then ignored')
const templateArg = z
  .string()
  .max(12000)
  .optional()
  .describe('The user’s "Evani upload" block exactly as they wrote it (Name, Folder, Tagline, Description, Licence, Tags, Credits, Uses, Includes, Branch of, Visibility, Whose work, Original link, Original author); it fills any field you don’t pass')
const detailArgs = {
  tagline: z.string().max(400).optional().describe('One line that says what it is (up to 120 characters)'),
  description: z.string().max(6000).optional().describe('A few plain sentences, at least 80 characters: what it is, what is in it, how to use it'),
  tags: tagsArg,
  credits: creditsArg,
  origin: z
    .string()
    .max(80)
    .optional()
    .describe(`The answer to the one question the user must be asked before anything is published: "${ORIGIN_QUESTION}" Give "own" (their own work) or "third-party-mit" (someone else's MIT work). Never guess it: ask the user. Written to evani.json as "origin"`),
  origin_source: z.string().max(400).optional().describe('Someone else’s MIT work only: where it came from, a web link starting with https:// (its GitHub page, download page or website)'),
  origin_author: z.string().max(200).optional().describe('Someone else’s MIT work only: the original author’s name or handle, as they write it, so they are credited'),
  uses: z
    .union([z.array(z.union([z.string().max(300), z.object({ ref: z.string().max(200), role: z.string().max(200).optional() })])).max(40), z.string().max(4000)])
    .optional()
    .describe('Separate model assets from the Evani library that a playground uses, by name or library link, each with a short role, e.g. [{"ref": "Stone Castle", "role": "the keep"}] or "Stone Castle — the keep" (role 80 characters at most; written to evani.json as "uses"). What the playground carries inside its own folder goes under includes'),
  includes: z
    .union([z.array(z.union([z.string().max(400), z.object({ name: z.string().max(200), type: z.string().max(20), path: z.string().max(300).optional(), role: z.string().max(200).optional() })])).max(40), z.string().max(8000)])
    .optional()
    .describe('A playground only: what it carries inside its own folder (its engines, HUD, Code Packs, models), each with a name, a type (engine, hud, codepack, model, texture, sound, image or other), the folder or file inside the playground and a short role, e.g. [{"name": "Ocean Engine", "type": "engine", "path": "engine/", "role": "the water"}] or "Ocean Engine (engine) — the water, in engine/". Shown on the playground’s page as "Included in this playground"; written to evani.json as "includes"'),
  kind: z
    .string()
    .max(40)
    .optional()
    .describe('Its one kind, picked by what it does: "playground" (' + PLAYGROUND_DEFINITION + ', with its engines, HUD and code inside, and a playable index.html demo, or a video if it needs installing), "scene" (a playground that is a place to fly around, such as the sun, the moon or a meadow: a web page with "freeRoam": true) or "asset" (a model or model pack). One only; ask the user if unsure. Engines, Code Packs and HUDs are refused on their own: they go inside the playground that uses them'),
  asset_type: assetTypeArg,
  size: sizeArg,
  kind_reason: z.string().max(200).optional().describe('One line on why that kind, e.g. "a whole playable world with its own water engine inside"')
}
export const publishShape = {
  template: templateArg,
  folder: z.string().min(1).max(400).optional().describe('The folder to publish, inside this project (relative to the project folder, or a full path inside it)'),
  title: z.string().min(1).max(100).optional().describe('The name people see, e.g. "Trail Kit"'),
  ...detailArgs,
  licence: licenceArg,
  visibility: z.enum(['public', 'private']).optional().describe('public (anyone can find and download it) or private (only the user)'),
  branch_of: z
    .string()
    .max(300)
    .optional()
    .describe('Optional: this is a branch of another library item (its Evani library link, id, @handle/slug or name), e.g. a cartoon style of someone’s castle. New items only; written to evani.json as "branch"'),
  branch_kind: z.enum(['style', 'variant']).optional().describe('With branch_of: "style" (the same idea in another look) or "variant" (a style with its own twist)')
}
export const versionShape = {
  item_id: itemId.describe('One of the user’s own items (evani_my_items)'),
  folder: publishShape.folder,
  template: templateArg,
  ...detailArgs,
  licence: z.string().max(60).optional().describe(`Only to switch an older item to an open licence: ${OPEN_LICENCE_CHOICES}`)
}
export const checkShape = {
  ...publishShape,
  item_id: itemId.optional().describe('Check a new version of this own item instead of a new item')
}

// ---- The current project's folders ----

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: scrubText(t) }], ...(isError ? { isError: true } : {}) })
const files = (n: number) => `${n} file${n === 1 ? '' : 's'}`
const isOutside = (rel: string) => rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel)

// A folder inside the project (never outside it, not even through a link or
// junction; never a hidden folder or node_modules, which uploads leave out).
export function folderInProject(projectDir: string, folder: unknown): { abs: string; rel: string } {
  const raw = typeof folder === 'string' ? folder.trim() : ''
  if (!raw) throw new PlatformError('Say which folder of this project to publish.')
  const root = path.resolve(projectDir)
  const abs = path.resolve(root, raw)
  const OUTSIDE = 'Only folders inside this project can be published from here, so nothing was offered.'
  if (isOutside(path.relative(root, abs))) throw new PlatformError(OUTSIDE)
  let realRoot: string
  let realAbs: string
  try {
    realRoot = fs.realpathSync.native(root)
    realAbs = fs.realpathSync.native(abs)
  } catch {
    throw new PlatformError('That folder can’t be found in this project.')
  }
  const rel = path.relative(realRoot, realAbs)
  if (isOutside(rel)) throw new PlatformError(OUTSIDE)
  const parts = rel ? rel.split(/[\\/]/) : []
  if (parts.some((p) => p.startsWith('.') || p.toLowerCase() === 'node_modules')) throw new PlatformError('Hidden folders and node_modules are never uploaded, so nothing was offered.')
  if (!fs.statSync(realAbs).isDirectory()) throw new PlatformError('That isn’t a folder.')
  return { abs: realAbs, rel: parts.length ? parts.join('/') : '.' }
}

// What the card showed: every file's path, size and content.
// Text files count the same with CRLF or LF line endings (a binary file, one with a NUL byte, is as it is).
function stableData(data: Buffer): Buffer {
  if (data.subarray(0, 8000).includes(0) || !data.includes(13)) return data
  return Buffer.from(data.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
}
export function fingerprintOf(files: PackedFile[]): string {
  const h = crypto.createHash('sha256')
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const data = stableData(f.data)
    h.update(`${f.path}\u0000${data.length}\u0000`)
    h.update(crypto.createHash('sha256').update(data).digest())
  }
  return h.digest('hex')
}

// What was published from this project, so the same files are never offered or uploaded twice.
export interface PublishedRecord {
  projectId: string
  folder: string
  title?: string
  itemId?: string
  fingerprint: string
  visibility: string
  licence: string
  version?: number
}

// ---- Words ----

// A library filter from a tool's kind and asset_type: "biome", "asset", an old word ("engine", "package",
// "Code Pack": an asset of that sort), or an asset_type on its own (an asset of that sort).
export function filterOf(kind: unknown, assetType?: unknown): { kind: ItemKind; assetType?: AssetType; form?: PlaygroundForm } | undefined {
  const k = readKind(kind, assetType)
  if (k) return k
  const t = parseAssetType(assetType)
  return t ? { kind: 'asset', assetType: t } : undefined
}
// "biomes", "assets", "engine assets", "Code Pack assets", "model assets"
export const filterWords = (f: { kind: ItemKind; assetType?: AssetType; form?: PlaygroundForm }): string =>
  f.kind === 'asset' && f.assetType ? `${ASSET_TYPE_NAMES[f.assetType].word} assets` : f.kind === 'biome' && f.form === 'scene' ? 'scenes' : KIND_NAMES[f.kind].words
// The kind the server's library filter takes: "scene" for Scenes, else the kind.
const filterKind = (f?: { kind: ItemKind; form?: PlaygroundForm }): string | undefined => (f?.kind === 'biome' && f.form === 'scene' ? 'scene' : f?.kind)

export function itemLine(i: EvaniItem): string {
  const v = i.latestVersion ? `v${i.latestVersion}` : 'no version yet'
  const counts = `${i.downloads} download${i.downloads === 1 ? '' : 's'}, ${i.forks} fork${i.forks === 1 ? '' : 's'}`
  const own = i.visibility ? ` · ${i.visibility}` : ''
  const fork = i.forkOf ? ` · fork of ${publicName(i.forkOf.creatorHandle)}${i.forkOf.title ? `'s "${i.forkOf.title}"` : ''}` : ''
  const summary = i.summary ? ` — ${i.summary.replace(/\s+/g, ' ').slice(0, 160)}` : ''
  const why = i.hold?.length ? ` · NOT LISTED: ${i.hold.map((h) => `${h.message} Fix: ${h.fix}`).join(' ')}` : ''
  return `- "${i.title}" (${evaniKindWord(i.kind, i.assetType, i.form)}) by ${publicName(i.creator)} · ${i.licence.name || i.licence.id} licence · ${v} · ${counts}${own}${fork} · id: ${i.id}${summary}${why}`
}

// One line per item for evani_list_assets: kind, file size, licence, creator, id.
export function assetLine(i: EvaniItem): string {
  const size = i.size ? evaniSizeText(i.size) : 'size unknown'
  const v = i.latestVersion ? `v${i.latestVersion}` : 'no version yet'
  return `- "${i.title}" · ${evaniKindWord(i.kind, i.assetType, i.form)} · ${size} · ${i.licence.name || i.licence.id} licence · by ${publicName(i.creator)} · ${v} · id: ${i.id}`
}

// ---- The upload details (the template, then the fields given) ----

export interface PublishDetails {
  folder: string
  title: string
  tagline?: string
  description?: string
  licence?: string
  licenceText?: string // a licence the template named that isn't one of the library's
  tags?: string[]
  credits?: string[]
  uses?: (string | EvaniUse)[] // separate library models it uses (names or library links), each with an optional role
  includes?: (string | EvaniInclude)[] // a biome: what it carries inside its own folder (engines, HUD, Code Packs, models)
  kind?: ItemKind // the kind picked by the decision rule (the check confirms it from the files)
  form?: 'scene' // kind "scene": a playground in its Scene form
  assetType?: AssetType // an asset's sort, when given (or implied by an old kind word: "engine", "package")
  kindReason?: string // the one-line reason for that pick
  origin?: OriginInput // the answer to "Your own work, or someone else's MIT work?" (none given: the rulebook asks)
  branch?: { of: string; kind: string } // a new item that branches from another (kind checked by the rulebook)
  visibility?: EvaniVisibility
  itemId?: string
}

const listArg = (v: unknown, split: RegExp): string[] | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean).slice(0, 20) : typeof v === 'string' && v.trim() ? v.split(split).map((x) => x.trim()).filter(Boolean).slice(0, 20) : undefined
// The parts as given: strings ("Ocean Engine — the water") or {ref, role}; the rulebook reads and checks them.
const usesArg = (v: unknown): (string | EvaniUse)[] | undefined => {
  const list = Array.isArray(v) ? v : typeof v === 'string' && v.trim() ? v.split(/;|\n|,(?![^(]*\))/) : undefined
  const out = list
    ?.map((u): string | EvaniUse | undefined =>
      typeof u === 'string' ? u.trim() || undefined : u && typeof u === 'object' ? { ref: String((u as EvaniUse).ref ?? '').trim(), ...(typeof (u as EvaniUse).role === 'string' ? { role: (u as EvaniUse).role!.trim() } : {}) } : undefined
    )
    .filter((u): u is string | EvaniUse => u !== undefined)
    .slice(0, 40)
  return out?.length ? out : undefined
}
const textArg = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)
// What a biome carries inside it, as given: strings ("Ocean Engine (engine) — the water, in engine/") or
// {name, type, path, role}; the rulebook reads and checks them.
const includesArg = (v: unknown): (string | EvaniInclude)[] | undefined => {
  const list = Array.isArray(v) ? v : typeof v === 'string' && v.trim() ? v.split(/;|\n/) : undefined
  const out = list
    ?.map((e): string | EvaniInclude | undefined => {
      if (typeof e === 'string') return e.trim() || undefined
      if (!e || typeof e !== 'object') return undefined
      const o = e as Record<string, unknown>
      return {
        name: String(o.name ?? '').trim(),
        type: String(o.type ?? '').trim(),
        ...(typeof o.path === 'string' ? { path: o.path.trim() } : {}),
        ...(typeof o.role === 'string' ? { role: o.role.trim() } : {})
      }
    })
    .filter((e): e is string | EvaniInclude => e !== undefined)
    .slice(0, 40)
  return out?.length ? out : undefined
}

// The refusal for an engine, a Code Pack, a HUD or loose textures, sounds or pictures: what the rule is and what to do.
export const closedRefusal = (message: string = ONLY_BIOMES_AND_MODELS): string => `${message} ${ONLY_BIOMES_AND_MODELS_FIX}`

// The details a tool call gives: the "Evani upload" template first, then any field passed on its own (those win).
export function publishDetails(args: unknown): { ok: true; details: PublishDetails } | { ok: false; message: string } {
  const a = (args ?? {}) as Record<string, unknown>
  let t: Partial<TemplateFields> = {}
  if (typeof a.template === 'string' && a.template.trim()) {
    const parsed = parseUploadTemplate(a.template)
    if (parsed.ok) t = parsed.fields
    else if (!(textArg(a.folder, 400) && textArg(a.title, 100))) return { ok: false, message: parsed.message }
  }
  const given = typeof a.licence === 'string' ? (licenceById(a.licence.trim())?.id ?? licenceFromText(a.licence)) : undefined
  const licence = given ?? (a.licence === undefined ? t.licence : undefined)
  const branchOf = textArg(a.branch_of, 300) ?? t.branchOf
  const branchKind = textArg(a.branch_kind, 20) ?? t.branchKind ?? ''
  // Exactly one kind, biome or asset: a list, several kinds or an unknown word is refused here, plainly.
  // The old words ("engine", "package", "code pack") are an asset of that sort; asset_type names the sort.
  // The one rule: biomes and models only. A HUD, an engine, a Code Pack or loose textures, sounds or
  // pictures are refused here, before any check or card (the server refuses them again).
  const closed = closedKindMessage(a.kind, a.asset_type) || (isHudWord(a.asset_type) ? ONLY_BIOMES_AND_MODELS : '')
  if (closed) return { ok: false, message: closedRefusal(closed) }
  const one = readOneKind(a.kind)
  if ('problem' in one) return { ok: false, message: one.problem }
  const typeGiven = textArg(a.asset_type, 20)
  const typed = typeGiven ? parseAssetType(typeGiven) : undefined
  if (typeGiven && !typed) return { ok: false, message: `"${typeGiven}" isn’t a sort of asset: say ${ASSET_TYPES.join(', ')}.` }
  if (typed && 'kind' in one && one.kind === 'biome') return { ok: false, message: 'A playground has no asset_type: leave it out, or pick asset if it is one piece.' }
  if (typed && 'assetType' in one && one.assetType && one.assetType !== typed)
    return { ok: false, message: `The kind says ${ASSET_TYPE_NAMES[one.assetType].word} but asset_type says ${ASSET_TYPE_NAMES[typed].word}: give one sort only.` }
  const kind: ItemKind | undefined = 'kind' in one ? one.kind : typed ? 'asset' : undefined
  const assetType: AssetType | undefined = kind === 'asset' ? (('assetType' in one ? one.assetType : undefined) ?? typed) : undefined
  const kindReason = textArg(a.kind_reason, 200)
  const origin = readOrigin({ origin: { type: textArg(a.origin, 80) ?? t.whose, source: textArg(a.origin_source, 400) ?? t.originSource, author: textArg(a.origin_author, 200) ?? t.originAuthor } })
  const details: PublishDetails = {
    folder: textArg(a.folder, 400) ?? t.folder ?? '',
    title: (textArg(a.title, 100) ?? t.name ?? '').replace(/\s+/g, ' '),
    ...(textArg(a.tagline, 400) ?? t.tagline ? { tagline: textArg(a.tagline, 400) ?? t.tagline } : {}),
    ...(textArg(a.description, 6000) ?? t.description ? { description: textArg(a.description, 6000) ?? t.description } : {}),
    ...(licence ? { licence } : {}),
    ...(!licence && a.licence === undefined && t.licenceText ? { licenceText: t.licenceText } : {}),
    ...(!licence && typeof a.licence === 'string' && a.licence.trim() ? { licenceText: a.licence.trim().slice(0, 60) } : {}),
    ...(listArg(a.tags, /[,;]/) ?? t.tags ? { tags: listArg(a.tags, /[,;]/) ?? t.tags } : {}),
    ...(listArg(a.credits, /;|,(?![^(]*\))/) ?? t.credits ? { credits: listArg(a.credits, /;|,(?![^(]*\))/) ?? t.credits } : {}),
    ...(usesArg(a.uses) ?? t.uses ? { uses: usesArg(a.uses) ?? t.uses } : {}),
    ...(includesArg(a.includes) ?? t.includes ? { includes: includesArg(a.includes) ?? t.includes } : {}),
    ...(kind ? { kind } : {}),
    ...(kind === 'biome' && 'form' in one && one.form === 'scene' ? { form: 'scene' as const } : {}),
    ...(assetType ? { assetType } : {}),
    ...(kindReason ? { kindReason: kindReason.replace(/\s+/g, ' ') } : {}),
    ...(branchOf ? { branch: { of: branchOf, kind: branchKind } } : {}),
    ...(origin ? { origin } : {}),
    ...(a.visibility === 'public' || a.visibility === 'private' ? { visibility: a.visibility } : t.visibility ? { visibility: t.visibility } : {}),
    ...(textArg(a.item_id, 64) ?? t.item ? { itemId: textArg(a.item_id, 64) ?? t.item } : {})
  }
  return { ok: true, details }
}

const MARK = { pass: '✓', warn: '!', block: '✗' } as const

// What a check found, for Claude: the kind and why, the checklist, then what to fix.
export function checkText(report: UploadReport, where: string): string {
  const d = report.detected
  const lines = [
    d.kind ? `Detected: ${kindLabel(d.kind, d.assetType, report.manifest.form)} (because ${d.because}).` : `Detected: can’t tell what this is, because ${d.because}. ${d.fix ?? ''}`.trim(),
    `Folder: ${where === '.' ? 'the whole project' : where} (${files(report.stats.files)}).`,
    'Checklist:',
    ...report.checklist.map((c) => `${MARK[c.state]} ${c.label}`)
  ]
  if (report.blocks.length) lines.push(`Must fix before it can be published (${report.blocks.length}):`, ...problemLines(report.blocks).map((l) => `- ${l}`))
  if (report.warns.length) lines.push(`Warnings: it can be published, but stays unlisted until a new version fixes these (${report.warns.length}):`, ...problemLines(report.warns).map((l) => `- ${l}`))
  lines.push(
    report.blocks.length
      ? 'Not ready: fix the problems above in the folder, then check again.'
      : report.warns.length
        ? 'Ready to offer with evani_publish, but it would go in unlisted until the warnings are fixed (better to fix them first).'
        : 'Ready: offer it with evani_publish (the user still decides on the card).'
  )
  return lines.join('\n')
}

const SIGNED_OUT = new Set(['not-signed-in', 'expired-session', 'revoked-session', 'bad-session', 'device-mismatch', 'refresh-reuse'])
const signedOut = (e: unknown) => e instanceof PlatformError && !!e.code && SIGNED_OUT.has(e.code)

function failText(e: unknown, what: string): ToolResult {
  if (signedOut(e)) return text(NOT_SIGNED_IN, true)
  const why = e instanceof PlatformError ? e.message : e instanceof Error ? `Something went wrong: ${e.message}` : 'Something went wrong.'
  return text(`${what}: ${why}`.slice(0, 1000), true)
}

// ---- The desk ----

type Client = Pick<EvaniPlatformClient, 'status' | 'me' | 'ownItem' | 'library' | 'libraryPage' | 'fork' | 'upload' | 'download'> & Partial<Pick<EvaniPlatformClient, 'publicItem'>>

export interface EvaniToolDeps {
  client: () => Client
  projectDir: (projectId: string) => string // the project's folder; throws if it's gone
  raise: (input: RaiseInput) => AskRequest | null
  settle: (match: (r: AskRequest) => boolean, why: string) => void
  tell: (projectId: string, agentId: string, text: string) => Promise<void> | void // a message to whoever asked
  newId: () => string
  log?: (line: string) => void
  preview?: PreviewServers // the local preview of a web demo, one per waiting card (evaniPreviewCore.ts)
  ledger?: { load: () => PublishedRecord[]; save: (all: PublishedRecord[]) => void } // kept across restarts (optional)
  // ASK-25: this agent's step runs on Bypass permissions and the owner switched off "Even on Bypass, ask before:
  // Publishing something live" (src/shared/bypass.ts publishGoesAhead): it uploads straight away, with no card, and the
  // owner gets the same "is in the Evani library now" note. Left out, or false: the card, as always.
  bypassSkips?: (projectId: string, agentId: string) => boolean
  // CEO mode is on and the owner holds something in the project, or his holds there aren't known yet (OWN-13, the fourth
  // review's M1): no go-ahead without his own click, and a CEO mode answer on the card publishes nothing.
  ceoHeld?: (projectId: string) => boolean
  // His own click on this step's permission card just allowed it (ownerStepAllows.ts): with his switch off it goes ahead
  // as ASK-25 says, without a second card. Used up once read.
  ownerAllowedStep?: (projectId: string, agentId: string) => boolean
  // After the user's Publish click went through: what went out, with the SERVER's version number (never the
  // game project's suggested one). An Evani.Dev game records it back (--mark-published; evaniDevPublish.ts).
  // A plain line comes back when that recording failed; the publish itself stands.
  onPublished?: (rec: PublishedHook) => Promise<string | void> | string | void
  // The project's Evani.commons register (TOOL-43): an Evani library item evani_download or evani_fork installed.
  recordUse?: (projectId: string, entry: { id: string; ref: string | null; name: string; kind: string; source: 'community'; approved: boolean; via: 'download'; used_in: string[] }) => void
}

export interface PublishedHook {
  projectId: string
  folder: string // inside the project, relative: "publish/<game>" for an Evani.Dev game
  itemId: string
  version: number // the library's version number (the upload's reply)
}

// The card raised by the Evani.dev tab's Publish button (no Claude session asked): its outcome is shown
// to the user only, never sent to a thread.
export const EVANI_APP_AGENT = 'app'
export const EVANI_TAB_THREAD = 'The Evani.dev tab'

// How the agent's message about an upload begins: the owner's click, or the owner's switch (ASK-25).
export const CLICKED_LEAD = 'The user clicked Publish.'
export const BYPASS_LEAD = 'Published with no card: this project is on Bypass and the owner switched off asking before publishing (ASK-25).'

// What the tab's Publish button gets back from the desk (offerGame).
export type GameOffer =
  | { kind: 'card'; version: number; blocked: boolean; approved?: boolean } // the card is up in the project's chat (approved: settled by the tab's Publish press)
  | { kind: 'same'; version?: number; itemId?: string } // these very files were already published (as that version)
  | { kind: 'first' } // not in the library from this project yet: the first publish needs the user's answers (through Claude)
  | { kind: 'fail'; message: string; lines?: string[] }

export interface EvaniAnswer {
  delivery: 'app' | 'orchestrator' | 'thread'
  work?: Promise<void> // the upload, after a Publish click
}

export const evaniCardKeyPrefix = (projectId: string) => `evani:${projectId}:`

export function createEvaniToolDesk(d: EvaniToolDeps) {
  let published: PublishedRecord[] | undefined
  const ledger = (): PublishedRecord[] => {
    if (!published) {
      try {
        published = d.ledger?.load() ?? []
      } catch {
        published = []
      }
    }
    return published
  }
  const sameItem = (rec: PublishedRecord, projectId: string, folder: string, itemId?: string) =>
    rec.projectId === projectId && (rec.folder === folder || (!!itemId && rec.itemId === itemId))
  // The record of these very files (and the same visibility and licence) already published, if any.
  const alreadyPublished = (projectId: string, folder: string, fingerprint: string, visibility: string, licence: string, title: string, itemId?: string) =>
    ledger().find((r) => sameItem(r, projectId, folder, itemId) && r.fingerprint === fingerprint && r.visibility === visibility && r.licence === licence && (r.title ?? title) === title)
  const remember = (rec: PublishedRecord) => {
    const all = ledger()
    all.push(rec)
    try {
      d.ledger?.save(all.slice(-200))
    } catch (e) {
      d.log?.(`[evani] couldn't save the published list: ${(e as Error)?.message ?? e}`)
    }
  }
  async function status(): Promise<ToolResult> {
    try {
      const s = await d.client().status()
      const where = s.server === 'unreachable' ? ' The Evani server can’t be reached right now.' : ''
      if (!s.signedIn) return text(`${NOT_SIGNED_IN}${where}`)
      return text(`Signed in to the Evani library as ${publicName(s.handle)}.${where}`)
    } catch (e) {
      return failText(e, 'Couldn’t check the Evani sign-in')
    }
  }

  async function search(args: unknown): Promise<ToolResult> {
    const a = (args ?? {}) as { query?: unknown; kind?: unknown; asset_type?: unknown }
    const q = typeof a.query === 'string' ? a.query.slice(0, 100) : ''
    const f = filterOf(a.kind, a.asset_type)
    try {
      const items = (await d.client().library({ q, kind: filterKind(f), type: f?.assetType })).map(cleanItem)
      if (!items.length) return text(`Nothing in the Evani library matches${q ? ` "${q}"` : ''}${f ? ` (${filterWords(f)})` : ''}.`)
      const shown = items.slice(0, 20)
      return text(`${items.length} item${items.length === 1 ? '' : 's'} in the Evani library${q ? ` for "${q}"` : ''}:\n${shown.map(itemLine).join('\n')}${items.length > shown.length ? `\n(and ${items.length - shown.length} more: narrow the search)` : ''}`)
    } catch (e) {
      return failText(e, 'Couldn’t search the Evani library')
    }
  }

  async function list(args: unknown): Promise<ToolResult> {
    const a = (args ?? {}) as { kind?: unknown; asset_type?: unknown; query?: unknown; page_size?: unknown; cursor?: unknown }
    const f = filterOf(a.kind, a.asset_type)
    const q = typeof a.query === 'string' ? a.query.slice(0, 100) : ''
    const size = Number.isInteger(a.page_size) ? Math.min(Math.max(a.page_size as number, 1), 60) : 20
    const cursor = typeof a.cursor === 'string' && a.cursor.trim() ? a.cursor.trim().slice(0, 200) : undefined
    try {
      const page = await d.client().libraryPage({ q, kind: filterKind(f), type: f?.assetType, limit: size, cursor })
      const items = page.items.map(cleanItem)
      const what = `${f ? filterWords(f) : 'items'}${q ? ` matching "${q}"` : ''}`
      if (!items.length) return text(cursor ? `No more ${what} in the Evani library.` : `No ${what} in the Evani library yet.`)
      const more = page.cursor
        ? `\nMore: call evani_list_assets again with cursor "${page.cursor}"${f ? ` and kind "${filterKind(f)}"` : ''}${f?.assetType ? ` and asset_type "${f.assetType}"` : ''}${q ? ' and the same query' : ''}.`
        : '\nThat’s all of them.'
      return text(`${items.length} ${what} in the Evani library${cursor ? ' (next page)' : ''}:\n${items.map(assetLine).join('\n')}${more}`)
    } catch (e) {
      return failText(e, 'Couldn’t list the Evani library')
    }
  }

  async function mine(): Promise<ToolResult> {
    try {
      const me = await d.client().me()
      const items = me.items.map(cleanItem)
      if (!items.length) return text(`@${me.handle} has no items in the Evani library yet.`)
      return text(`@${me.handle}'s items in the Evani library:\n${items.map(itemLine).join('\n')}`)
    } catch (e) {
      return failText(e, 'Couldn’t list your Evani library items')
    }
  }

  // An Evani library item in the register: lib:<item id> at its library version (a record only; a failure never undoes the install).
  function recordLibraryUse(projectId: string, itemId: string, r: { title: string; kind: string; assetType?: string; version: number; folder: string }): void {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(itemId)) return
    try {
      d.recordUse?.(projectId, { id: `lib:${itemId}`, ref: r.version > 0 ? `lib:${itemId}#v${r.version}` : null, name: r.title, kind: r.assetType ?? r.kind, source: 'community', approved: true, via: 'download', used_in: [r.folder.replace(/\\/g, '/')] })
    } catch (e) {
      d.log?.(`[evani] couldn't note ${itemId} in the project's register: ${(e as Error)?.message ?? e}`)
    }
  }

  async function download(projectId: string, args: unknown): Promise<ToolResult> {
    const a = (args ?? {}) as { item_id?: unknown; version?: unknown }
    try {
      const dir = d.projectDir(projectId)
      const r = await d.client().download(String(a.item_id ?? ''), dir, typeof a.version === 'number' ? a.version : undefined)
      recordLibraryUse(projectId, String(a.item_id ?? ''), r)
      return text(`Installed "${r.title}" (${evaniKindWord(r.kind, r.assetType)}, version ${r.version}, ${files(r.files)}) into this project at ${r.folder}.`)
    } catch (e) {
      return failText(e, 'Nothing was installed')
    }
  }

  async function fork(projectId: string, args: unknown): Promise<ToolResult> {
    const a = (args ?? {}) as { item_id?: unknown; title?: unknown; visibility?: unknown }
    let item: EvaniItem
    try {
      d.projectDir(projectId) // the project must still be there before anything is made
      item = cleanItem(
        await d.client().fork(String(a.item_id ?? ''), {
          ...(typeof a.title === 'string' && a.title.trim() ? { title: a.title.trim().slice(0, 100) } : {}),
          visibility: a.visibility === 'public' ? 'public' : 'private'
        })
      )
    } catch (e) {
      return failText(e, 'Nothing was forked')
    }
    const credit = item.forkOf ? `a fork of ${publicName(item.forkOf.creatorHandle)}${item.forkOf.title ? `'s "${item.forkOf.title}"` : ''}` : 'a fork'
    const made = `Forked: "${item.title}" is now in the user's own library (${item.visibility ?? 'private'}, id: ${item.id}), ${credit}, ${item.licence.name || item.licence.id} licence. Keep the original creator's credit.`
    try {
      const r = await d.client().download(item.id, d.projectDir(projectId))
      recordLibraryUse(projectId, item.id, r)
      return text(`${made} Installed it into this project at ${r.folder} (${files(r.files)}).`)
    } catch (e) {
      const f = failText(e, 'but it wasn’t installed')
      return text(`${made} ${f.content[0].text}`, true)
    }
  }

  // The folder checked against the rulebook, as it would go out. For a new version, the
  // item's own name, licence and kind, and its details unless new ones were given.
  async function plan(projectId: string, x: PublishDetails, own?: EvaniItem) {
    // An older engine, Code Pack or loose texture, sound or picture item takes no new versions.
    if (own && !isPublishable(own))
      throw new PlatformError(closedRefusal(`"${own.title}" is ${kindWordOf(own.kind, own.assetType)}, so it takes no new versions. ${ONLY_BIOMES_AND_MODELS}`), 'kind-closed')
    const dir = d.projectDir(projectId)
    const where = folderInProject(dir, x.folder)
    // New items: MIT unless another open licence was chosen.
    let details: PublishDetails = !own && !x.licence && !x.licenceText ? { ...x, licence: DEFAULT_LICENCE } : x
    let kept: EvaniBranch | undefined
    let originDefault: Origin | undefined // a new version that doesn't say: the item's own answer (older items count as own work)
    if (own) {
      const full = await d.client().ownItem(own.id)
      kept = full.item.branchOf ?? own.branchOf
      originDefault = full.item.origin ?? own.origin ?? { type: 'own' }
      details = {
        ...x,
        branch: undefined, // a new version keeps the item's branch; it never sends one
        title: own.title,
        // An older item with a retired licence switches to the open one given.
        licence: x.licence && x.licence !== own.licence.id ? x.licence : own.licence.id,
        tagline: x.tagline ?? full.tagline,
        description: x.description ?? full.description,
        tags: x.tags ?? full.tags
      }
    }
    const p: UploadPlan = planUpload(
      where.abs,
      uploadDetails({ title: details.title, tagline: details.tagline, description: details.description, licenceId: details.licence ?? '', tags: details.tags, credits: details.credits, uses: details.uses, includes: details.includes, kind: details.kind, ...(details.form ? { form: details.form } : {}), assetType: details.assetType, branch: details.branch as EvaniUploadMeta['branch'], origin: details.origin, rightsConfirmed: true }),
      own ? { kind: own.kind, ...(own.assetType ? { assetType: own.assetType } : {}), ...(own.form ? { form: own.form } : {}) } : undefined,
      originDefault
    )
    if (!p.files.length) throw new PlatformError('That folder has no files to upload, so nothing was offered.')
    return { where, plan: p, details, kept }
  }

  // The branch the card shows: a new version's own (kept), or the one this upload declares,
  // with the parent's name when it is a library link or id the library can show.
  async function cardBranch(m: { branch?: { of: string; kind: string } }, kept?: EvaniBranch): Promise<(EvaniBranch & { kept?: boolean }) | undefined> {
    if (kept) return { ...kept, kept: true }
    if (!m.branch?.of) return undefined
    const kind = m.branch.kind === 'variant' ? 'variant' : 'style'
    const ref = parseUseRef(m.branch.of)
    if (ref?.by === 'id') {
      try {
        const c = d.client()
        if (typeof c.publicItem === 'function') return { of: m.branch.of, title: (await c.publicItem(ref.id)).item.title, kind }
      } catch {
        // Unknown or not public: the server says so at Publish; the card shows what was given.
      }
    }
    return { of: m.branch.of, kind }
  }

  // Checks everything a card needs; throws a PlatformError with plain words when it can't be offered.
  async function prepare(projectId: string, x: PublishDetails) {
    d.projectDir(projectId)
    const me = await d.client().me() // signed in, and the session works
    if (!me.handle) throw new PlatformError('Sign in to the Evani library first.', 'not-signed-in')
    let own: EvaniItem | undefined
    if (x.itemId !== undefined) {
      own = me.items.map(cleanItem).find((i) => i.id === x.itemId)
      if (!own) throw new PlatformError('That isn’t one of your own items (evani_my_items lists them), so nothing was offered.')
    }
    const p = await plan(projectId, x, own)
    return { handle: me.handle, own, ...p, fingerprint: fingerprintOf(p.plan.files) }
  }

  // The dry run: the same check evani_publish runs, nothing offered or uploaded.
  async function check(projectId: string, args: unknown): Promise<ToolResult> {
    const got = publishDetails(args)
    if (!got.ok) return text(got.message, true)
    const x = got.details
    if (!x.folder) return text('Say which folder of this project to check (folder, or Folder: in the template).', true)
    try {
      let own: EvaniItem | undefined
      if (x.itemId) {
        const me = await d.client().me()
        own = me.items.map(cleanItem).find((i) => i.id === x.itemId)
        if (!own) throw new PlatformError('That isn’t one of your own items (evani_my_items lists them).')
      }
      const { where, plan: p, details, kept } = await plan(projectId, x, own)
      const notes: string[] = []
      if (kept) notes.push(`Branch: ${evaniBranchLine(kept)}, kept from the item (a new version never changes it).`)
      else if (own && x.branch) notes.push('Note: a new version keeps the item’s branch, so the branch given was left out.')
      else if (p.report.manifest.branch?.of && !p.report.blocks.some((b) => b.code === 'branch-bad'))
        notes.push(`Branch: ${evaniBranchLine({ of: p.report.manifest.branch.of, kind: p.report.manifest.branch.kind === 'variant' ? 'variant' : 'style' })}. The library checks the parent when it is published: it must be in the library (or the user’s own), the same kind, and its licence must allow forks.`)
      if (x.licenceText) notes.push(`Note: "${x.licenceText}" isn’t one of the library’s licences (${OPEN_LICENCE_CHOICES}).`)
      if (!own && !x.licence && !x.licenceText) notes.push(`Note: the licence will be ${DEFAULT_LICENCE} (the default); say if the user wants CC0, CC BY 4.0 or Apache-2.0.`)
      if (!own && !x.visibility) notes.push('Note: say whether it is public or private when you publish.')
      if (p.report.kind === 'biome') {
        const inc = p.report.manifest.includes ?? []
        notes.push(
          inc.length
            ? `Included in this playground (shown on its page): ${inc.map(includeLine).join('; ')}.`
            : 'Included: nothing listed. List what it carries inside (its engines, HUD, Code Packs, models) as includes, e.g. [{"name": "Ocean Engine", "type": "engine", "path": "engine/", "role": "the water"}].'
        )
      }
      const said = checkOrigin(p.report.manifest.origin)
      if (said.ok) notes.push(`Whose work: ${originWords(said.ok)}. The card shows this and "${RIGHTS_LINE}".`)
      else notes.push(`Whose work: not answered yet. Ask the user, in these words: "${ORIGIN_QUESTION}" If it is someone else's, also ask for the original source link and the original author's name. Then pass origin ("own" or "third-party-mit"), origin_source and origin_author (or put "origin" in evani.json). Never guess the answer.`)
      const t = pickPreviewTarget(p.files.map((f) => f.path), manifestOf(p.files))
      notes.push(
        t.kind === 'web'
          ? `Preview: the card will have a Preview button that opens ${t.entry} (${t.because}) in the Browser tab from a local address; repeat that address to the user.`
          : t.kind === 'files'
            ? 'Preview: no web page in it (add an index.html, or a demo/ or examples/ page, if one would help), so the card shows its preview picture and README.'
            : 'Preview: nothing for the card to show (no page, README or preview picture): tell the user what to look at and where.'
      )
      const head = own ? `Checking version ${(own.latestVersion ?? 0) + 1} of "${own.title}".` : `Checking "${details.title || '(no name yet)'}".`
      return text([head, checkText(p.report, where.rel), ...notes].join('\n'))
    } catch (e) {
      return failText(e, 'Couldn’t check that folder')
    }
  }

  function offer(projectId: string, agentId: string, card: EvaniPublishCard, key: string): ToolResult {
    // A newer offer for the same folder takes over from one still waiting.
    d.settle(
      (r) => r.state === 'pending' && r.projectId === projectId && !!r.evani && r.evani.folder === card.folder,
      agentId === EVANI_APP_AGENT ? 'Publish was pressed again since; the newer card is the one.' : 'Claude offered it again since; the newer card is the one.'
    )
    const question = evaniPublishQuestion(card)
    const facts = evaniPublishFacts(card)
    const raised = d.raise({
      source: 'evani',
      key,
      projectId,
      agentId,
      ...(agentId === EVANI_APP_AGENT ? { thread: EVANI_TAB_THREAD } : {}),
      original: {
        question,
        reason: evaniPublishFace(card),
        context: facts,
        impact: card.build?.blocked ? 'Nothing can be uploaded until the problems are fixed.' : 'Nothing is uploaded unless the user clicks Publish.',
        options: [...EVANI_PUBLISH_OPTIONS],
        ...(card.title?.trim() ? { subject: `“${card.title.trim().slice(0, 90)}” for the Evani library` } : {})
      },
      choicesOnly: true,
      evani: card
    })
    if (!raised) {
      void d.preview?.stop(key)
      return text('Evani.App couldn’t show the publish card right now, so nothing was offered. Try again later.', true)
    }
    return text(
      `Waiting for the user: Evani.App is showing them a card, "${question}" (${facts}) with Publish and Not now. ` +
        'Nothing is uploaded unless they click Publish. ' +
        `${previewToolLine(card.preview)} ` +
        'Don’t wait for it and don’t ask again: their choice reaches you later as a message. ' +
        'Never upload it any other way. To change who can see it or the licence, call the tool again with the new choice (the newer card replaces this one).'
    )
  }

  // The card for a checked folder, or the reasons it can't be offered.
  // game: the Evani.dev tab's Publish button (offerGame): the build's lines go on the card, and the
  // outcome is reported in plain fields as well as the tool text.
  async function offerChecked(projectId: string, agentId: string, x: PublishDetails, game?: { build: EvaniGameBuild; report: (o: GameOffer) => void }): Promise<ToolResult> {
    try {
      const p = await prepare(projectId, x)
      const r = p.plan.report
      if (r.blocks.length || !r.kind) {
        game?.report({ kind: 'fail', message: 'The library’s upload check found problems in the package:', lines: problemLines(r.blocks.length ? r.blocks : r.warns).slice(0, 12) })
        return text(`Nothing was offered: the folder doesn’t pass the Evani upload rules yet.\n${checkText(r, p.where.rel)}`, true)
      }
      const own = p.own
      const licence = licenceById(p.details.licence)!
      const switched = own && licence.id !== own.licence.id ? own.licence.name || own.licence.id : undefined
      const m = r.manifest
      const vis = own ? (own.visibility === 'private' ? 'private' : 'public') : x.visibility!
      const dup = alreadyPublished(projectId, p.where.rel, p.fingerprint, vis, licence.id, own ? own.title : m.title, own?.id)
      if (dup) {
        // Nothing changed since the user's Publish: no new card, no duplicate version.
        d.settle((q) => q.state === 'pending' && q.projectId === projectId && !!q.evani && q.evani.folder === p.where.rel, 'Already published with no changes.')
        game?.report({ kind: 'same', ...(dup.version ? { version: dup.version } : {}), ...(dup.itemId ? { itemId: dup.itemId } : {}) })
        return text(`Already published with no changes: "${own ? own.title : m.title}" in ${p.where.rel} is the same as${dup.version ? ` version ${dup.version}` : ' what the user already published'}. No card was shown and nothing was uploaded. Change the files first if a new version is wanted.`)
      }
      // What the user can look at first: a local demo page, or the card's picture and README.
      const key = `${evaniCardKeyPrefix(projectId)}${d.newId()}`
      const target = pickPreviewTarget(p.plan.files.map((f) => f.path), manifestOf(p.plan.files))
      // ASK-25: no card to wait on (never for the Evani.dev tab's own button, which is the owner's press already).
      const goesAhead = !game && agentId !== EVANI_APP_AGENT && (!!d.bypassSkips?.(projectId, agentId) || (!!d.ceoHeld?.(projectId) && !!d.ownerAllowedStep?.(projectId, agentId)))
      let url: string | undefined
      if (target.kind === 'web' && d.preview && !goesAhead) {
        try {
          url = await d.preview.ensure(key, p.where.abs, target.entry, p.plan.files.map((f) => f.path))
        } catch (e) {
          d.log?.(`[evani] the preview didn’t start: ${(e as Error)?.message ?? e}`)
        }
      }
      const branch = await cardBranch(m, p.kept)
      const origin = checkOrigin(m.origin).ok // the clean answer (the rulebook already blocked an unclear one)
      const version = own ? (own.latestVersion ?? 0) + 1 : undefined
      // The game project's own idea of the next number: the library's is the one used; say so when they differ.
      const build = game ? { ...game.build, ...(version && game.build.suggested !== null && game.build.suggested !== version ? { versionNote: EVANI_VERSION_DIFFERS } : {}) } : undefined
      const card: EvaniPublishCard = {
        title: own ? own.title : m.title,
        kind: r.kind,
        ...(r.kind === 'biome' && m.form === 'scene' ? { form: 'scene' as const } : {}),
        kindBecause: r.detected.because,
        ...(x.kindReason && x.kind === r.kind && (!x.assetType || x.assetType === r.detected.assetType) ? { kindReason: x.kindReason } : {}),
        ...(r.kind === 'asset' && r.detected.assetType ? { assetType: r.detected.assetType } : {}),
        // A biome is shown working: its playable demo page, or its video when it needs installing.
        ...(r.kind === 'biome' && r.detected.runs ? { runs: r.detected.runs } : {}),
        ...(r.kind === 'biome' && r.detected.demo ? { demo: r.detected.demo } : {}),
        ...(r.kind === 'biome' && r.detected.video ? { video: r.detected.video } : {}),
        ...(m.tagline ? { tagline: m.tagline } : {}),
        ...(m.description ? { description: m.description } : {}),
        ...(m.tags.length ? { tags: m.tags } : {}),
        ...(m.credits.length ? { credits: m.credits } : {}),
        ...(m.uses?.length ? { uses: m.uses } : {}),
        ...(r.kind === 'biome' && m.includes?.length ? { includes: m.includes } : {}),
        ...(origin ? { origin } : {}),
        ...(branch ? { branch } : {}),
        ...(r.warns.length ? { warnings: r.warns.map((w) => ({ message: w.message, fix: w.fix })) } : {}),
        visibility: own ? (own.visibility === 'private' ? 'private' : 'public') : x.visibility!,
        licence: { id: licence.id, name: licence.name || licence.id },
        ...(switched ? { licenceWas: switched } : {}),
        handle: p.handle,
        folder: p.where.rel,
        files: p.plan.files.length,
        bytes: p.plan.files.reduce((n, f) => n + f.size, 0),
        list: p.plan.files.slice(0, EVANI_CARD_FILES).map((f) => f.path),
        skipped: p.plan.skipped,
        ...(own ? { itemId: own.id, version } : {}),
        fingerprint: p.fingerprint,
        preview: cardPreview(target, url),
        ...(build ? { build } : {})
      }
      if (goesAhead) return await publishNow(projectId, agentId, card, key)
      const shown = offer(projectId, agentId, card, key)
      if (game) game.report(shown.isError ? { kind: 'fail', message: 'Evani.App couldn’t show the publish card right now. Try again in a moment.' } : { kind: 'card', version: version ?? 1, blocked: false })
      return shown
    } catch (e) {
      const f = failText(e, 'Nothing was offered')
      game?.report({ kind: 'fail', message: signedOut(e) ? 'Sign in to the Evani library first (Settings, then Evani library).' : f.content[0].text })
      return f
    }
  }

  // The newest library item this project published from that folder (published.json), if any.
  function itemOf(projectId: string, folder: string): PublishedRecord | undefined {
    return [...ledger()].reverse().find((r) => r.projectId === projectId && r.folder === folder && !!r.itemId)
  }

  // The Evani.dev tab's Publish button (evaniDevPublish.ts), after the game's build: a new version of
  // the library item this project published from `folder` before, with the build's lines on the card.
  // A build that isn't ready (a failed check, over the limit) gets the card without a Publish button.
  // The card belongs to the tab (EVANI_APP_AGENT): its outcome goes to the user, not to a thread.
  async function offerGame(projectId: string, g: { folder: string; build: EvaniGameBuild; files?: string[] }): Promise<GameOffer> {
    const rec = itemOf(projectId, g.folder)
    if (!rec?.itemId) return { kind: 'first' }
    if (!g.build.blocked) {
      let out: GameOffer = { kind: 'fail', message: 'Nothing was offered.' }
      await offerChecked(projectId, EVANI_APP_AGENT, { folder: g.folder, title: '', itemId: rec.itemId }, { build: g.build, report: (o) => (out = o) })
      return out
    }
    // Not ready: no upload is possible, so the card only shows why (no rulebook run, no fingerprint).
    try {
      d.projectDir(projectId)
      const me = await d.client().me()
      if (!me.handle) throw new PlatformError('Sign in to the Evani library first.', 'not-signed-in')
      const own = me.items.map(cleanItem).find((i) => i.id === rec.itemId)
      if (!own) return { kind: 'fail', message: 'The library item this game was published as isn’t one of your items any more, so nothing was offered.' }
      const version = (own.latestVersion ?? 0) + 1
      const list = (g.files ?? []).slice(0, EVANI_CARD_FILES)
      const shown = offer(projectId, EVANI_APP_AGENT, {
        title: own.title,
        kind: own.kind,
        ...(own.assetType ? { assetType: own.assetType } : {}),
        visibility: own.visibility === 'private' ? 'private' : 'public',
        licence: { id: own.licence.id, name: own.licence.name || own.licence.id },
        ...(own.origin ? { origin: own.origin } : {}),
        handle: me.handle,
        folder: g.folder,
        files: g.files?.length ?? 0,
        bytes: g.build.size.bytes,
        list,
        skipped: 0,
        itemId: own.id,
        version,
        fingerprint: '', // never uploadable
        preview: { kind: 'none' },
        build: g.build
      }, `${evaniCardKeyPrefix(projectId)}${d.newId()}`)
      return shown.isError ? { kind: 'fail', message: 'Evani.App couldn’t show the publish card right now. Try again in a moment.' } : { kind: 'card', version, blocked: true }
    } catch (e) {
      return { kind: 'fail', message: signedOut(e) ? 'Sign in to the Evani library first (Settings, then Evani library).' : failText(e, 'Nothing was offered').content[0].text }
    }
  }

  async function publish(projectId: string, agentId: string, args: unknown): Promise<ToolResult> {
    const got = publishDetails(args)
    if (!got.ok) return text(`${got.message} Nothing was offered.`, true)
    const x = got.details
    if (x.itemId) return offerChecked(projectId, agentId, x) // the template named an own item: a new version
    if (!x.folder) return text('Say which folder of this project to publish (folder, or Folder: in the template), so nothing was offered.', true)
    if (!x.title) return text('Give it a name (title, or Name: in the template), so nothing was offered.', true)
    if (!x.licence && x.licenceText) return text(`"${x.licenceText}" isn’t one of the library’s licences. Choose ${OPEN_LICENCE_CHOICES} (MIT if unsure), so nothing was offered.`, true)
    if (!x.visibility) return text('Say whether it is public or private, so nothing was offered.', true)
    return offerChecked(projectId, agentId, x)
  }

  async function publishVersion(projectId: string, agentId: string, args: unknown): Promise<ToolResult> {
    const got = publishDetails(args)
    if (!got.ok) return text(`${got.message} Nothing was offered.`, true)
    const x = got.details
    if (!x.itemId) return text('Say which of your own items this is a new version of (item_id), so nothing was offered.', true)
    if (!x.folder) return text('Say which folder of this project to publish, so nothing was offered.', true)
    return offerChecked(projectId, agentId, x)
  }

  // The user's Publish click (or ASK-25's go-ahead, `lead` says which): check that what goes out is what the card
  // showed, then upload.
  async function upload(r: Pick<AskRequest, 'projectId' | 'evani'>, lead = CLICKED_LEAD): Promise<{ message: string; done?: PublishedHook }> {
    const c = r.evani!
    // A build that isn't ready never goes out, whatever the answer says.
    if (c.build?.blocked || !c.fingerprint) throw new PlatformError('This build isn’t ready to publish, so nothing was uploaded.', 'not-ready')
    const dir = d.projectDir(r.projectId)
    const me = await d.client().me()
    if (me.handle !== c.handle) throw new PlatformError(`Evani.App is signed in as @${me.handle || 'nobody'} now, not @${c.handle} as the card said.`, 'other-account')
    const where = folderInProject(dir, c.folder)
    const { files } = collectFiles(where.abs)
    if (fingerprintOf(files) !== c.fingerprint) throw new PlatformError('The folder changed after the card was shown, so what the user approved isn’t what would go out.', 'changed')
    const licenceId = licenceById(c.licence.id)?.id
    if (!licenceId || !isOpenLicence(licenceId)) throw new PlatformError(`That licence isn’t one the Evani library offers any more. Choose ${OPEN_LICENCE_CHOICES}.`)
    // A second click on the same files (or a card raised before they were published): nothing to do.
    const dup = alreadyPublished(r.projectId, c.folder, c.fingerprint, c.visibility, licenceId, c.title, c.itemId)
    if (dup) throw new PlatformError(`"${c.title}" was already published with exactly these files${dup.version ? ` (version ${dup.version})` : ''}, so nothing was uploaded again.`, 'duplicate')
    const done = await d.client().upload(where.abs, {
      kind: c.kind,
      ...(c.kind === 'biome' && c.form === 'scene' ? { form: 'scene' as const } : {}),
      ...(c.kind === 'asset' && c.assetType ? { assetType: c.assetType } : {}),
      title: c.title,
      ...(c.tagline ? { tagline: c.tagline } : {}),
      ...(c.description ? { description: c.description } : {}),
      ...(c.tags ? { tags: c.tags } : {}),
      ...(c.credits ? { credits: c.credits } : {}),
      ...(c.uses ? { uses: c.uses } : {}),
      ...(c.kind === 'biome' && c.includes ? { includes: c.includes } : {}),
      ...(c.origin ? { origin: { type: c.origin.type, source: c.origin.source ?? '', author: c.origin.author ?? '' } } : {}),
      ...(c.branch && !c.branch.kept && !c.itemId ? { branch: { of: c.branch.of, kind: c.branch.kind } } : {}),
      rightsConfirmed: true, // the user's own Publish click, on a card that says so (or their switch, ASK-25)
      licenceId,
      visibility: c.visibility,
      ...(c.itemId ? { itemId: c.itemId } : {}),
      ...(c.itemId && c.licenceWas ? { switchLicence: true } : {})
    })
    const item = cleanItem(done.item)
    remember({ projectId: r.projectId, folder: c.folder, title: c.title, itemId: item.id, fingerprint: c.fingerprint, visibility: c.visibility, licence: licenceId, version: done.version })
    const unlisted = done.warnings.length
      ? ` It is in unlisted (only @${c.handle} can see it) until ${done.warnings.some((w) => /^Publish a playground that shows it/.test(w.fix)) ? 'a published playground lists it under "uses" (or a new version fixes the rest)' : 'a new version fixes'}: ${done.warnings.map((w) => `${w.message} Fix: ${w.fix}`).join(' ')}`
      : item.hold?.length
        ? ` It waits for a quick check before it is listed: ${item.hold.map((h) => h.message).join(' ')}`
        : ''
    return {
      message:
        `${lead} "${item.title}" (${kindLabel(done.kind, done.assetType, done.form)}) is in the Evani library now: version ${done.version}, ${item.visibility ?? c.visibility}, ` +
        `${item.licence.name || c.licence.name} licence, ${done.files} files (${evaniSizeText(done.bytes)} packed), as @${c.handle} (id: ${item.id}).${unlisted}`,
      // The server's own version number: the one the game project records.
      done: { projectId: r.projectId, folder: c.folder, itemId: item.id, version: done.version }
    }
  }

  // The card's Preview (the user's click, or the card showing): a web demo is served here
  // (only while the card waits) and its address given; otherwise the picture and README.
  // Read-only: nothing is uploaded or changed.
  async function previewOf(r: AskRequest): Promise<EvaniPreviewInfo> {
    const c = r.evani
    if (!c || r.fyi) return { kind: 'none' }
    try {
      const where = folderInProject(d.projectDir(r.projectId), c.folder)
      const { files } = collectFiles(where.abs)
      const paths = files.map((f) => f.path)
      const target = pickPreviewTarget(paths, manifestOf(files))
      if (target.kind === 'web') {
        if (r.state !== 'pending' || !d.preview) return { kind: 'web', error: 'This card is settled, so there is no preview to open any more.' }
        return { kind: 'web', url: await d.preview.ensure(r.key ?? r.id, where.abs, target.entry, paths) }
      }
      return filesPreview(where.abs, target)
    } catch (e) {
      return { kind: 'none', error: e instanceof PlatformError ? e.message : 'The preview couldn’t be opened.' }
    }
  }

  // Answered on the card: Publish (the user's own click only) or Not now. Returns how the
  // outcome reaches the agent; after Publish, `work` is the upload and its message.
  // Fail closed: a reading that throws counts as held.
  const ceoHeldNow = (projectId: string): boolean => {
    try {
      return !!d.ceoHeld?.(projectId)
    } catch {
      return true
    }
  }

  function answer(r: AskRequest): EvaniAnswer {
    const c = r.evani
    if (!c || r.fyi) return { delivery: 'app' }
    // The Evani.dev tab's own card: the outcome is the user's to see, no thread is told.
    const fromTab = r.agentId === EVANI_APP_AGENT
    const who: EvaniAnswer['delivery'] = fromTab ? 'app' : r.agentId === 'orchestrator' ? 'orchestrator' : 'thread'
    const tellAgent = (t: string) => (fromTab ? undefined : d.tell(r.projectId, r.agentId, t))
    if (r.state !== 'answered') return { delivery: 'app' }
    const picked = (r.original.options ?? []).indexOf(r.answer ?? '')
    const name = c.itemId ? `version ${c.version ?? 'next'} of "${c.title}"` : `"${c.title}"`
    // A build that isn't ready has no Publish: any answer only closes it.
    if (c.build?.blocked) return { delivery: 'app' }
    // Only your own click publishes, or CEO mode's Publish (OWN-13: you chose to let the orchestrator decide) while you
    // hold nothing in the project: never an answer decided while you were away, nor CEO mode's while you hold something
    // or your holds aren't known (the fourth review's M1).
    if (picked !== 0 || (r.auto && (!r.auto.ceo || ceoHeldNow(r.projectId)))) {
      const said = `The user chose Not now: ${name} was not published and nothing was uploaded. Don't publish it another way; if they want it later, offer again.`
      return { delivery: who, work: Promise.resolve(tellAgent(said)).catch((e) => d.log?.(`[evani] couldn't tell the agent: ${(e as Error).message}`)) }
    }
    const work = deliver({ projectId: r.projectId, agentId: r.agentId, card: c, key: r.key ?? r.id, fromTab, lead: CLICKED_LEAD, tell: tellAgent })
      .then(() => undefined)
      .catch((e) => d.log?.(`[evani] after Publish: ${(e as Error)?.message ?? e}`))
    return { delivery: who, work }
  }

  // After Publish (the owner's click, or ASK-25's go-ahead): upload, show the owner a heads-up with what went out (or why
  // not), tell the agent, and note it in the game project. Resolves with what the agent is told.
  async function deliver(o: { projectId: string; agentId: string; card: EvaniPublishCard; key: string; fromTab: boolean; lead: string; tell?: (t: string) => unknown }): Promise<{ ok: boolean; message: string }> {
    const c = o.card
    const name = c.itemId ? `version ${c.version ?? 'next'} of "${c.title}"` : `"${c.title}"`
    const failLead = `${o.lead.replace(/\.$/, '')}, but `
    let message: string
    let ok = true
    let done: PublishedHook | undefined
    // The heads-up's plain face for a failure; the exact error goes under Details.
    let failFace = 'Something went wrong while uploading, so nothing new is in the library. The exact error is under Details.'
    try {
      ;({ message, done } = await upload({ projectId: o.projectId, evani: c }, o.lead))
    } catch (e) {
      ok = false
      const why = signedOut(e) ? NOT_SIGNED_IN : e instanceof PlatformError ? e.message : `Something went wrong: ${(e as Error)?.message ?? e}`
      if (signedOut(e)) failFace = 'You aren’t signed in to the Evani library, so nothing was uploaded. Sign in under Settings, then try again.'
      else if (e instanceof PlatformError && e.code === 'changed') failFace = 'The files changed after the card was shown, so nothing was uploaded. Claude can offer it again.'
      else if (e instanceof PlatformError && isVisibleText(e.message)) failFace = `${e.message.trim().replace(/[.!]?$/, '.')} Nothing new is in the library.`
      const changed = e instanceof PlatformError && e.code === 'changed' ? ' Call the tool again so the user sees what would go out now.' : ''
      message = `${failLead}${name} couldn't be published: ${why}${changed} Nothing new is in the library.`
    }
    message = scrubText(message)
    d.log?.(`[evani] ${message.slice(0, 300)}`)
    // A heads-up for the user too, so the click visibly did something (and, with no card, so they see what went live).
    d.raise({
      source: 'evani',
      key: `${o.key}:done`,
      projectId: o.projectId,
      agentId: o.agentId,
      ...(o.fromTab ? { thread: EVANI_TAB_THREAD } : {}),
      fyi: true,
      original: {
        // Plain face: no version number. The library's own number (it can differ from the card's
        // when another version went in meanwhile) and the exact facts or error go under Details.
        question: ok ? `${c.itemId ? `The new version of "${c.title}"` : `"${c.title}"`} is in the Evani library now.` : `Couldn't publish ${c.itemId ? `the new version of "${c.title}"` : `"${c.title}"`} to the Evani library.`,
        reason: ok ? evaniPublishFace({ ...c, build: undefined }) : failFace,
        context: ok
          ? `${c.itemId ? `Version ${done?.version ?? c.version ?? 'next'}. ` : ''}${evaniPublishFacts({ ...c, build: undefined })}`
          : message.replace(failLead, '').slice(0, 400),
        impact: ''
      }
    })
    await o.tell?.(message)
    // Recorded back to the game project (an Evani.Dev game: --mark-published v<server's number>).
    // A failure there never undoes the publish: the owner is told plainly.
    if (done && d.onPublished) {
      let note: string | void
      try {
        note = await d.onPublished(done)
      } catch (e) {
        note = `Published, but the project could not note it; run Publish again to retry the note. (${(e as Error)?.message ?? e})`
      }
      if (note) {
        d.log?.(`[evani] ${scrubText(note).slice(0, 300)}`)
        d.raise({
          source: 'evani',
          key: `${o.key}:noted`,
          projectId: o.projectId,
          agentId: o.agentId,
          ...(o.fromTab ? { thread: EVANI_TAB_THREAD } : {}),
          fyi: true,
          original: {
            question: `"${c.title}" is published, but the project could not note it.`,
            reason: 'It is in the library; only the project’s own record of it is missing. Press Publish again to retry; the exact message is under Details.',
            context: `Version ${done.version}. ${scrubText(note).slice(0, 400)}`,
            impact: ''
          }
        })
      }
    }
    return { ok, message }
  }

  // ASK-25: on Bypass with the owner's publish ask off, no card: a newer offer for the same folder still closes an older
  // card, and the upload runs now; its outcome is this tool call's answer.
  async function publishNow(projectId: string, agentId: string, card: EvaniPublishCard, key: string): Promise<ToolResult> {
    d.settle((r) => r.state === 'pending' && r.projectId === projectId && !!r.evani && r.evani.folder === card.folder, 'Published straight away since (Bypass, with publish asks off).')
    d.log?.(`[evani] publishing ${card.folder} with no card: Bypass, and the owner switched off asking before publishing`)
    const out = await deliver({ projectId, agentId, card, key, fromTab: false, lead: BYPASS_LEAD })
    return text(out.message, !out.ok)
  }

  return { status, search, list, mine, download, fork, check, publish, publishVersion, answer, previewOf, offerGame, itemOf }
}

export type EvaniToolDesk = ReturnType<typeof createEvaniToolDesk>
