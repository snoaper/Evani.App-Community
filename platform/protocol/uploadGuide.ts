// The instruction packet: how to upload to the Evani library, in plain words,
// built from the rulebook (uploadRules.ts) so the help can't drift from the
// checks. Also the "Evani upload" prompt template the user gives the
// orchestrator, and its parser. No Node imports: the window uses it too.

import { ASSET_TYPE_NAMES, DEFAULT_LICENCE, ENGINE_RUNTIME_NOTE, INCLUDE_TYPE_NAMES, ITEM_KINDS, KIND_NAMES, LICENCES, licenceById, ONLY_BIOMES_AND_MODELS, ONLY_BIOMES_AND_MODELS_FIX, OPEN_LICENCE_CHOICES, OPEN_PROMISE, PLAYGROUND_MAX_TOTAL_BYTES, PLAYGROUND_MAX_TOTAL_MB, PLAYGROUND_SIZE_RULE, PUBLISHABLE_ASSET_TYPES, SCENE_NAMES, UPLOAD_LIMITS, type AssetType, type ItemKind } from './catalog.ts'
import { ART_PACK_WORDS, CHECKLISTS, cleanIncludes, cleanUses, COMMONS_UPLOAD_LINES, COMMONS_UPLOAD_RULE, DECISION_STEPS, type IncludeEntry, INCLUDES_RULE, type UseEntry, KIND_SPECS, LIMITS, ONE_KIND_RULE, ONLY_RULE, RULES, ruleLevel, SCENE_RULE, SCENE_SPEC, SORT_SPECS, SORTS, USES_RULE, type Sort } from './uploadRules.ts'
import { ORIGIN_QUESTION, RIGHTS_LINE } from './origin.ts'
import { BRANCH_NAMES, CHECKUP_ABOUT, CHECKUP_TEXT, LADDER, parseBranchKind, STAGE_ORDER, STAGES, type BranchKind } from './stages.ts'

// ---- The template ----

export const UPLOAD_TEMPLATE_HEADER = 'Evani upload'

export const UPLOAD_TEMPLATE = [
  UPLOAD_TEMPLATE_HEADER,
  'Name: <your name for it>',
  'Folder: <folder in this project>',
  'Tagline: <one line that says what it is>',
  'Description: <a few sentences: what it is, what is in it, how to use it>',
  `Licence: ${DEFAULT_LICENCE}`,
  'Whose work: <your own work, or someone else’s MIT work>',
  'Original link: <only for someone else’s MIT work: the link it came from, https://…>',
  'Original author: <only for someone else’s MIT work: who made it>',
  'Tags: <2 to 8 words people would search for, separated by commas>',
  'Credits: <optional: anyone else to credit>',
  'Includes: <a playground: what is inside its folder (its engines, HUD, code, models), each as Name (type) — role, in folder/, separated by semicolons: Destruction Engine (engine) — breaks the walls, in engine/; Fortress HUD (hud) — health and score, in hud/>',
  'Uses: <optional: model assets from the library it uses, by name or library link, each with a short role, separated by semicolons: Stone Castle Kit — the castle>',
  'Branch of: <optional: the library item this is a style or variant of, then (style) or (variant)>',
  'Visibility: public'
].join('\n')

export interface TemplateFields {
  name: string
  folder: string
  tagline?: string
  description?: string
  licence?: string // a licence id, when it matched one
  licenceText?: string // what was written, when it didn't
  whose?: string // "own" or "someone else's MIT work", as written
  originSource?: string // someone else's MIT work: where it came from
  originAuthor?: string // someone else's MIT work: who made it
  size?: string // old: a world size ("Medium"). A "Size:" line is still read so old templates work, then ignored: a playground has no size.
  tags?: string[]
  credits?: string[]
  includes?: IncludeEntry[] // a biome: the parts inside its own folder (name, type, path, role)
  uses?: UseEntry[] // separate library items it uses (names or library links), each with an optional role
  visibility?: 'public' | 'private'
  item?: string // a new version of this own item (its id)
  branchOf?: string // a branch of this item (its link, id, @handle/slug or name)
  branchKind?: BranchKind // "style" or "variant" (missing when it wasn't said)
}

export type TemplateResult = { ok: true; fields: TemplateFields } | { ok: false; message: string }

const KEYS: Record<string, keyof TemplateFields | 'licence'> = {
  name: 'name',
  title: 'name',
  folder: 'folder',
  tagline: 'tagline',
  description: 'description',
  licence: 'licence',
  license: 'licence',
  'whose work': 'whose',
  whose: 'whose',
  origin: 'whose',
  'original link': 'originSource',
  'original source': 'originSource',
  source: 'originSource',
  'source link': 'originSource',
  'original author': 'originAuthor',
  'original creator': 'originAuthor',
  'original credit': 'originAuthor',
  size: 'size',
  'playground size': 'size',
  'biome size': 'size', // the old name still reads
  footprint: 'size',
  tags: 'tags',
  credits: 'credits',
  credit: 'credits',
  includes: 'includes',
  included: 'includes',
  inside: 'includes',
  uses: 'uses',
  'branch of': 'branchOf',
  branch: 'branchOf',
  parent: 'branchOf',
  visibility: 'visibility',
  item: 'item',
  'new version of': 'item',
  update: 'item'
}

const KEY_LINE = /^\s*(?:[-*]\s+)?\**\s*([A-Za-z][A-Za-z ]{1,20}?)\s*\**\s*:\s*(.*)$/
const HEADER = /^\s*(?:#+\s*)?\**\s*evani upload\s*\**\s*:?\s*$/i
const unfilled = (v: string) => !v || /^<[^>]*>$/.test(v.trim()) || /^(n\/a|none|-)$/i.test(v.trim())

// A licence id from what someone wrote: "MIT", "cc by 4.0", "free", "any use"...
// Retired licences still map to their ids, so the rules can say plainly that
// they aren't offered any more.
export function licenceFromText(v: string): string | undefined {
  const t = v.trim().toLowerCase().replace(/[\s_]+/g, ' ')
  if (!t) return undefined
  const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
  for (const l of LICENCES) if (squash(l.id) === squash(t) || squash(l.name.replace(/ \(retired\)$/, '')) === squash(t)) return l.id
  if (/^(mit( licen[cs]e)?|free|free to use|open|open source|any ?use|anything|use for anything)$/.test(t)) return 'MIT'
  if (/^cc ?0|public domain/.test(t)) return 'CC0-1.0'
  if (/use only|evani only/.test(t)) return 'EVANI-USE-ONLY'
  if (/^apache/.test(t)) return 'Apache-2.0'
  if (/by[ -]?sa/.test(t)) return 'CC-BY-SA-4.0'
  if (/^(cc )?by( 4(\.0)?)?$|creative commons attribution$/.test(t)) return 'CC-BY-4.0'
  return undefined
}

// Reads the first "Evani upload" block in a message, ignoring anything around
// it. Lines are "Key: value"; a line without a key continues the one before;
// the block ends at a code fence, or at a line after a blank line that isn't a key.
export function parseUploadTemplate(text: unknown): TemplateResult {
  const lines = typeof text === 'string' ? text.replace(/\r\n?/g, '\n').split('\n') : []
  const start = lines.findIndex((l) => HEADER.test(l))
  if (start < 0) return { ok: false, message: `There’s no "${UPLOAD_TEMPLATE_HEADER}" block. Start it with a line that says "${UPLOAD_TEMPLATE_HEADER}", then Name: and Folder: lines.` }
  const raw: Record<string, string> = {}
  let last: string | null = null
  let blank = false
  for (const line of lines.slice(start + 1)) {
    if (/^\s*```/.test(line)) {
      if (Object.keys(raw).length) break
      continue
    }
    if (!line.trim()) {
      blank = true
      continue
    }
    const m = KEY_LINE.exec(line)
    const key = m ? KEYS[m[1].trim().toLowerCase()] : undefined
    if (m && key) {
      raw[key] = m[2].trim()
      last = key
      blank = false
      continue
    }
    if (blank || !last) break // chatter after the block
    raw[last] = `${raw[last]}${last === 'description' ? '\n' : ' '}${line.trim()}`
  }
  const val = (k: string) => (unfilled(raw[k] ?? '') ? '' : raw[k].trim())
  const name = val('name').replace(/\s+/g, ' ').slice(0, 100)
  const folder = val('folder').replace(/^["'`]|["'`]$/g, '')
  const missing = [!name && 'Name', !folder && 'Folder'].filter(Boolean)
  if (missing.length) return { ok: false, message: `The ${UPLOAD_TEMPLATE_HEADER} block needs ${missing.join(' and ')}: ${missing.map((k) => (k === 'Name' ? 'what to call it' : 'which folder of this project to publish')).join('; ')}.` }
  const fields: TemplateFields = { name, folder }
  if (val('tagline')) fields.tagline = val('tagline')
  if (val('description')) fields.description = val('description')
  const lic = val('licence')
  if (lic) {
    const id = licenceFromText(lic)
    if (id) fields.licence = id
    else fields.licenceText = lic.slice(0, 60)
  }
  if (val('whose')) fields.whose = val('whose').slice(0, 80)
  if (val('originSource')) fields.originSource = val('originSource').split(/\s+/)[0].slice(0, 300)
  if (val('originAuthor')) fields.originAuthor = val('originAuthor').slice(0, 120)
  if (val('size')) fields.size = val('size').slice(0, 60)
  if (val('tags')) fields.tags = val('tags').split(/[,;]/).map((t) => t.trim()).filter(Boolean).slice(0, 20)
  if (val('includes')) fields.includes = cleanIncludes(val('includes'))
  if (val('uses')) fields.uses = cleanUses(val('uses'))
  if (val('credits')) fields.credits = val('credits').split(/;|,(?![^(]*\))/).map((t) => t.trim()).filter(Boolean).slice(0, 20)
  const vis = val('visibility').toLowerCase()
  if (vis.startsWith('pub')) fields.visibility = 'public'
  else if (vis.startsWith('priv')) fields.visibility = 'private'
  if (val('item')) fields.item = val('item').slice(0, 64)
  const branch = parseBranchLine(val('branchOf'))
  if (branch) Object.assign(fields, branch)
  return { ok: true, fields }
}

// "Stone Castle (style)", "variant of https://evani.app/items/i_…", "@ann/castle, style".
export function parseBranchLine(v: string): { branchOf: string; branchKind?: BranchKind } | null {
  let t = String(v ?? '').trim()
  if (!t) return null
  let kind: BranchKind | null = null
  const lead = /^(style|variant)\s+of\s+/i.exec(t)
  if (lead) {
    kind = parseBranchKind(lead[1])
    t = t.slice(lead[0].length)
  }
  const tail = /(?:\s*[,;:–-]\s*|\s*\(\s*|\s+)(?:a\s+)?(style|variant)\s*\)?\s*$/i.exec(t)
  if (tail) {
    kind = kind ?? parseBranchKind(tail[1])
    t = t.slice(0, tail.index)
  }
  t = t.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim().slice(0, 300)
  if (!t) return null
  return kind ? { branchOf: t, branchKind: kind } : { branchOf: t }
}

// ---- The guide ----

export interface GuideKind {
  sort: Sort // which set of rules: a playground, an engine asset, a Code Pack asset or an art asset
  kind: ItemKind
  assetType?: AssetType
  label: string
  short: string
  what: string
  examples: string
  notHere: string
  lines: string[] // what this kind needs, in plain words
  checklist: string[]
  layout: string[]
}

export interface UploadGuide {
  onlyRule: string[] // the one rule: playgrounds and assets only
  includes: string[] // what a playground includes, and how to list it
  intro: string
  open: string // everything on Evani is open for anyone to use
  whose: string[] // the one question: your own work, or someone else's MIT work
  size: string[] // how big a playground can be: 40 MB in total, no world size
  freeRoam: string[] // a playground must support Free roam, said in evani.json or evani.toml
  scenes: string[] // a Scene: the playground form people fly around (the sun, the moon, a meadow), versus a game example
  steps: string[]
  everyItem: string[]
  whatGoesWhere: string[] // each kind in one line, in Markdown bold
  oneKind: string // an item is just one kind
  decision: string[] // how to pick the one kind, in order
  usesRule: string // composite items: each part under "uses" with a role
  detection: string[] // how Evani tells the kind from the files
  kinds: GuideKind[]
  neverAllowed: string[]
  unlisted: string
  branches: string[] // Ladder with Links: one parent, "style" or "variant"
  stages: string[] // Draft, Listed, Trusted, Featured, and how a stage slips
}

// The sorts that can be published now (a biome, and a model asset). Engines and Code Packs are older items only.
export const OPEN_SORTS: readonly Sort[] = SORTS.filter((s) => s === 'biome' || s === 'art')
const INCLUDE_TYPES_TEXT = Object.keys(INCLUDE_TYPE_NAMES).join(', ')

export function uploadGuide(): UploadGuide {
  return {
    onlyRule: [
      'A **playground** carries everything that runs it (its engines, HUD, Code Packs, scripts, models, textures, sounds) inside its own folder, and lists them under "includes" in evani.json.',
      'A **model asset** is a prop or a model pack (with its own textures and animations).',
      'Engines, Code Packs, HUDs, and textures, sounds or pictures on their own are never published by themselves: new items and new versions of that sort are refused. Anyone who wants one downloads the playground and takes out the part they need.'
    ],
    includes: [
      `type is one of: ${INCLUDE_TYPES_TEXT} (anything else reads as other). name up to 80 characters, role up to 80, at most 40 entries. A path must point at a folder or file that is in the playground.`,
      'In the upload template: `Includes: Destruction Engine (engine) — breaks the walls, in engine/; Fortress HUD (hud) — health and score, in hud/`.',
      'The playground’s page shows them as “Included in this playground”.',
      '“uses” stays for references to separate library items (a model asset by name or link, with a role). Playgrounds published before this rule, with only “uses”, still show as before.'
    ],
    intro:
      'You don’t upload by hand. Fill in the template below and send it to this project’s orchestrator: it checks the folder, works out whether it’s a playground or a model asset (the only two things Evani.app takes), fixes what it can, and then shows you a Publish card. Nothing goes out until you click Publish.',
    open: `${OPEN_PROMISE} So every item uses an open licence: ${OPEN_LICENCE_CHOICES}. MIT is the default. ${ENGINE_RUNTIME_NOTE}`,
    whose: [
      `Every upload answers one question: “${ORIGIN_QUESTION}” Library items are MIT, so someone else’s work is fine as long as it is MIT and they are credited.`,
      'Your own work: nothing more to say. Someone else’s MIT work: give the link it came from (https://…) and the original author’s name, so the original is credited. In evani.json: "origin": {"type": "own"}, or "origin": {"type": "third-party-mit", "source": "https://…", "author": "Jane Doe"}.',
      'Someone else’s MIT work has to be shared under the MIT licence. Without an answer (and, for someone else’s work, the link and author) it can’t be published.',
      `The Publish card shows your answer and says: “${RIGHTS_LINE}” Item pages show the credit and say how to get it in Evani.App. Every download comes with a LICENSE (MIT, your @handle on the copyright line) and a CREDITS.md that names the original source and author. A playground made with Evani.Dev also carries ENGINE-LICENSE.txt for the engine runtime inside it (MIT).`,
      'Older items (published before this question) count as the uploader’s own work, and nothing about them changes.'
    ],
    size: [
      PLAYGROUND_SIZE_RULE,
      `The limit is ${PLAYGROUND_MAX_TOTAL_BYTES.toLocaleString('en-GB')} bytes (${PLAYGROUND_MAX_TOTAL_MB} MB): the sum of the sizes of all the files in the package, uncompressed, so zipping it up doesn’t help. Evani.Dev games are held to the same number when they are shipped.`,
      'A playground over the limit is refused, with its actual size and what to do: shrink textures or models, or remove unused files. A new version is held to the same limit. The demo video and screenshots of one that needs installing, and its preview picture, are files in the package too, so they count towards the limit (a video is still never over 60 MB or 2 minutes).',
      'There is no world size to pick or to say: an old “size” in evani.json or the details is accepted and ignored. Playgrounds published earlier with a size keep working; the size is no longer shown.'
    ],
    freeRoam: [
      'Every playground must support Free roam: a mode where people roam around it with no goals or timer. The site shows a Free roam button only for playgrounds that say they support it.',
      'Say so in evani.json: "freeRoam": true (once the game really supports it). Evani.Dev games say it in evani.toml instead: free_roam = true under [playground].',
      'A new playground, or a new version of one, that doesn’t say it is refused. Playgrounds listed before this rule keep their place but show no Free roam button until their next version says it. Model assets are not affected.'
    ],
    scenes: [
      'Playgrounds come in two forms. A **playground** is a game example: it has goals, rules or a score. A **scene** is a place to fly around freely, with no goals or timer: the sun, the moon, a meadow. Scenes are listed under their own Scenes button on evani.app, and a scene’s page opens with “▶ Fly around”.',
      SCENE_RULE,
      'In evani.json: "kind": "scene", "freeRoam": true, and its engine and code listed under "includes". A scene is stored as a playground (kind playground, form scene), so it keeps Make it yours, branches and the stages. Older versions of Evani.App see it as an ordinary playground.',
      'A playground that says nothing stays a game example. The owner of evani.app can move an item between playground and scene (re-checked by the same rules); a creator moves their own by saying it in a new version.'
    ],
    steps: [
      'Copy the template, or put it straight into the message box.',
      'Fill in Name (what people will see) and Folder (which folder of this project), say whose work it is, and, for a playground, keep it to 40 MB in total. The rest helps: a one-line tagline, a few sentences and some tags. Licence is MIT unless you change it.',
      'Send it. Evani works out what kind of item it is from the files, and lists anything to fix.',
      'Click Publish on the card when you’re happy.'
    ],
    everyItem: [
      `A name (${LIMITS.titleMin} to ${LIMITS.titleMax} characters), a one-line tagline (up to ${LIMITS.taglineMax}), a description of at least ${LIMITS.descriptionMin} characters and ${LIMITS.tagsMin} to ${LIMITS.tagsMax} tags.`,
      `A preview picture at the top of the folder: preview.png, .jpg or .webp, at least ${LIMITS.previewGoodSide} pixels, square or 16:9, up to 5 MB.`,
      'A README.md that says what it is and how to use it.',
      `An open licence (${OPEN_LICENCE_CHOICES}; MIT if unsure) and a LICENSE file that matches it.`
    ],
    whatGoesWhere: [...ITEM_KINDS.map((k) => KIND_SPECS[k]), SCENE_SPEC].map((k) => `**${k.label}**: ${k.what} For example: ${k.examples}. ${k.notHere}`),
    oneKind: ONE_KIND_RULE,
    decision: DECISION_STEPS,
    usesRule: USES_RULE,
    detection: [
      'A page at the top (index.html) that starts a world (a world file or models) makes a **playground** that runs in a browser: the site plays it on its page in a safe frame. A game engine project (a .tscn, .unity or .umap scene) with a video of it running makes a **playground** that needs installing.',
      'Code on its own (an engine that runs every frame, a Code Pack called when needed, or a HUD) is refused: put it inside the playground that uses it and list it under that playground’s "includes". A package.json decides nothing either way.',
      'A world file (scene.gltf, .glb or biome.json, or a name with scene, world or level) with the models, textures and sounds it places makes a **playground**; its own scripts may sit inside it.',
      'Models (with their own textures and animations) make a **model asset**. Textures, sounds, pictures or fonts with no model are refused on their own: put them inside the model or playground that uses them.',
      `Code inside a model asset is refused, and so is an art pack (${ART_PACK_WORDS}) of anything but models.`,
      'Anything else, or a mix it can’t settle, is refused with a note on what to add. It never guesses, and a list or several kinds at once is refused: one kind per item.'
    ],
    kinds: OPEN_SORTS.map((s) => ({
      sort: s,
      kind: SORT_SPECS[s].kind,
      ...(SORT_SPECS[s].assetType ? { assetType: SORT_SPECS[s].assetType } : {}),
      label: SORT_SPECS[s].label,
      short: SORT_SPECS[s].short,
      what: SORT_SPECS[s].what,
      examples: SORT_SPECS[s].examples,
      notHere: SORT_SPECS[s].notHere,
      lines: SORT_SPECS[s].needs,
      checklist: CHECKLISTS[s].map((c) => c.label),
      layout: SORT_SPECS[s].layout
    })),
    neverAllowed: [
      'Private files and secrets: .env files, keys (.pem, .key, id_rsa), .npmrc, certificates, or API keys and tokens inside files.',
      'Programs and installers (.exe, .dll, .app, .apk and the like), and archives (.zip, .rar, .7z): include the files themselves.',
      'Files whose contents don’t match their names (say, a program renamed .png), links that point outside the folder, and paths that climb out of it.',
      'Placeholder words ("lorem ipsum", "untitled", "test"), empty files, and exact copies of items already in the library.',
      'Scenes, models or demo pages that point to missing files or to files on the internet.',
      `Videos other than MP4 or WebM, or over ${UPLOAD_LIMITS.maxVideoBytes / 1024 / 1024} MB or ${UPLOAD_LIMITS.maxVideoSeconds / 60} minutes.`
    ],
    unlisted:
      'Problems marked “warning” don’t stop the upload, but the item stays out of the library (only you can see it) until a new version fixes them. A playground without its playable demo or video stays unlisted the same way. Engines and Code Packs published before the rule stay unlisted until a published playground lists them under “uses”; they take no new versions. Your items under Settings › Evani library say why.',
    branches: [
      `An item can be a branch of one other item of the same kind. A **style**: ${BRANCH_NAMES.style.about.replace(/^The/, 'the')} A **variant**: ${BRANCH_NAMES.variant.about.replace(/^A /, 'a ')}`,
      'Say it when you first publish: "Branch of: <the parent’s library link, id, @handle/slug or name> (style)" in the template, or "branch": {"of": "…", "kind": "style"} in evani.json. A new version keeps its branch.',
      'The parent must be in the library (or be your own item), and its licence must let other people build on it. An item can’t be a branch of itself or of one of its own branches.',
      'Each branch is its own item with its own versions, and climbs the ladder on its own: a branch can rank above its parent. Its page says “Branch of …”, and the parent’s page lists its branches by kind.',
      'The parent’s creator and credits are added to the branch’s credits. Changing a branch after the first version is for the owner only, and is logged.'
    ],
    stages: [
      ...STAGE_ORDER.map((s) => `**${STAGES[s].label}${STAGES[s].mark ? ` ${STAGES[s].mark}` : ''}**: ${STAGES[s].about}`),
      `Playgrounds that list an item under “uses” link to it. Only public playgrounds by other people count towards Trusted, each person once; your own playgrounds count zero. Downloads never count.`,
      `**${CHECKUP_TEXT}**: ${CHECKUP_ABOUT} The owner can mark finished work “stable” so a quiet year doesn’t count against it. Featured drops when an item leaves the library.`
    ]
  }
}

// The rulebook as Markdown (docs/evani-upload-rules.md is this, written out).
const INCLUDES_EXAMPLE = [
  '"includes": [',
  '  {"name": "Destruction Engine", "type": "engine", "path": "engine/", "role": "breaks the walls"},',
  '  {"name": "Fortress HUD", "type": "hud", "path": "hud/", "role": "health and score"},',
  '  {"name": "Save Code", "type": "codepack", "path": "src/save.js"},',
  '  {"name": "Stone Walls", "type": "model", "path": "models/walls/"}',
  ']'
].join('\n')
export function uploadRulesMarkdown(): string {
  const g = uploadGuide()
  const out: string[] = ['# Evani upload rules', '', '<!-- Generated from platform/protocol/uploadRules.ts and uploadGuide.ts: change those, then run `node scripts/gen-upload-rules-doc.mjs`. -->', '']
  out.push('## The one rule: playgrounds and assets only', '', ONLY_BIOMES_AND_MODELS, '', ...g.onlyRule.map((s) => `- ${s}`), '')
  out.push('### Evani.commons asset versions', '', COMMONS_UPLOAD_RULE, '', ...COMMONS_UPLOAD_LINES.map((s) => `- ${s}`), '', 'The package format, the server check and the API: docs/evani-commons.md.', '')
  out.push('### What a playground includes', '', 'The parts bundled inside a playground go under "includes" in its evani.json. Each entry has a name, a type, and optionally the folder (or file) inside the playground where it lives and a short role:', '', '```json', INCLUDES_EXAMPLE, '```', '', ...g.includes.map((s) => `- ${s}`), '')
  out.push(g.intro, '')
  out.push('## How to upload', '', ...g.steps.map((s, i) => `${i + 1}. ${s}`), '', '```', UPLOAD_TEMPLATE, '```', '')
  out.push('## Open for everyone', '', g.open, '')
  out.push('## Whose work is it?', '', ...g.whose.map((s) => `- ${s}`), '')
  out.push('## How big can a playground be?', '', ...g.size.map((s) => `- ${s}`), '')
  out.push('## Does a playground support Free roam?', '', ...g.freeRoam.map((s) => `- ${s}`), '')
  out.push('## Scenes: playgrounds to fly around', '', ...g.scenes.map((s) => `- ${s}`), '')
  out.push('## Every item needs', '', ...g.everyItem.map((s) => `- ${s}`), '')
  out.push('## What kind is it?', '', ...g.whatGoesWhere.map((s) => `- ${s}`), '', g.oneKind, '')
  out.push('Pick the one kind by what it does, in this order (state the pick and a one-line reason; the uploader confirms it):', '', ...g.decision.map((s, i) => `${i + 1}. ${s}`), '', g.usesRule, '')
  out.push('Evani checks the pick against what the code does (a stated kind settles a close call):', '', ...g.detection.map((s) => `- ${s}`), '')
  out.push('Engines and Code Packs published before the one rule still load and download (older items stored the kind as `engine` or `package`; they are read as an asset of that sort), but take no new versions. In evani.json, write "kind": "playground" (the older word "biome" works too), "kind": "scene" for a scene, or "kind": "asset" for a model asset. Playgrounds install into evani/biomes/ and assets into evani/assets/.', '')
  for (const k of g.kinds) {
    out.push(`## ${k.label}`, '', `${k.what} For example: ${k.examples}.`, '', k.notHere, '', ...k.lines.map((s) => `- ${s}`), '', 'Checklist:', '', ...k.checklist.map((s) => `- ${s}`), '', 'Example folder:', '', '```', ...k.layout, '```', '')
  }
  out.push('## Branches', '', ...g.branches.map((s) => `- ${s}`), '')
  out.push('## Stages', '', ...g.stages.map((s) => `- ${s}`), '')
  out.push('## Never allowed', '', ...g.neverAllowed.map((s) => `- ${s}`), '')
  out.push('## Warnings keep an item unlisted', '', g.unlisted, '')
  const sortTitle = (s: Sort) => (s === 'biome' ? 'Playground' : s === 'art' ? 'Model asset' : `${ASSET_TYPE_NAMES[s].title} asset`)
  out.push('## Every check', '', `| Code | ${OPEN_SORTS.map(sortTitle).join(' | ')} | What it means | How to fix |`, `| --- | ${OPEN_SORTS.map(() => '---').join(' | ')} | --- | --- |`)
  const cell = (s: string) => s.replace(/\{path\}/g, 'a file').replace(/\{detail\}/g, '…').replace(/\|/g, '\\|')
  for (const [code, r] of Object.entries(RULES)) {
    const lv = (s: Sort) => ruleLevel(code, s) ?? '–'
    out.push(`| ${code} | ${OPEN_SORTS.map(lv).join(' | ')} | ${cell(r.message)} | ${cell(r.fix)} |`)
  }
  out.push('', '## Limits for new accounts', '', 'Accounts under 7 days old can upload 3 times a day, up to 20 MB each, and their first item waits for a quick check before it is listed. The server’s settings can change these numbers.', '')
  out.push('## Reports', '', 'Anyone can report an item as spam, copyright, unsafe, broken or inappropriate. When three different people report the same item, it leaves the library until the Evani team has looked at it.', '')
  // The Tabs gallery is its own gallery with its own checks (platform/protocol/tabGallery.ts); it doesn't loosen the one rule above.
  out.push(
    '## The Tabs gallery is separate',
    '',
    'Evani.App custom tabs are shared in their own Tabs gallery at evani.app/tabs, not in the Evani library. The library still takes only playgrounds and model assets, and engines, Code Packs, HUDs and loose textures, sounds or pictures are still never published on their own.',
    '',
    '- A tab is shared from Evani.App (Settings > Tabs > Share) or uploaded as a ZIP on the website by a signed-in maker. It is credited to the maker’s @handle, with its version and date.',
    '- The server runs pattern checks on every version. A clearly unsafe version (reviewer-steering text, a hidden payload, a tool tabs may never use, an unreadable file) is never listed.',
    '- The AI security check runs in the maker’s own Evani.App on their own AI provider (two independent passes; the stricter one counts). A web upload stays unlisted, "AI check pending", until the maker runs it. Evani makes no AI calls of its own.',
    '- Every version has a public scorecard: pattern checks, the AI check, the permissions it asks for and the runtime test (not available yet).',
    '- Installing a tab always runs Evani.App’s own compulsory review on the installer’s provider first, whatever the scorecard says. The user sees the report before confirming; a blocked tab can’t be installed.',
    '- Anyone can report a tab from its page. Evani can withdraw a tab: it leaves the gallery and goes on a block list that switches it off in Evani.App.',
    ''
  )
  return out.join('\n')
}

// platform/site/kinds.js: the kinds for the website (plain JS, no build), written
// by scripts/gen-upload-rules-doc.mjs so the site's filters, badges and help say
// what the rulebook says.
export function siteKindsJs(): string {
  const kinds = Object.fromEntries(
    // The asset kind shows as Assets on the site (Playgrounds and Assets).
    ITEM_KINDS.map((k) => [k, { title: KIND_NAMES[k].title, titles: KIND_NAMES[k].titles, short: KIND_SPECS[k].short, what: KIND_SPECS[k].what, examples: KIND_SPECS[k].examples, notHere: KIND_SPECS[k].notHere }])
  )
  const types = Object.fromEntries(
    // Only the sorts Evani.app takes (models): no Engine, Code Pack or other category on the site.
    PUBLISHABLE_ASSET_TYPES.map((t) => [t, { title: ASSET_TYPE_NAMES[t].title, titles: ASSET_TYPE_NAMES[t].titles, word: ASSET_TYPE_NAMES[t].word, open: true }])
  )
  return [
    '// Generated from platform/protocol/uploadRules.ts (KIND_SPECS): change that, then run `node scripts/gen-upload-rules-doc.mjs`.',
    '// What goes under each kind of the Evani library: two kinds, a playground and a model asset. Older items stored \'engine\' or \'package\' as the kind: kindOf() reads them as an asset of that sort.',
    `export const ONLY_RULE = ${JSON.stringify(ONLY_RULE)};`,
    `export const ONLY_FIX = ${JSON.stringify(ONLY_BIOMES_AND_MODELS_FIX)};`,
    `export const INCLUDES_RULE = ${JSON.stringify(INCLUDES_RULE)};`,
    `export const INCLUDE_TYPES = ${JSON.stringify(INCLUDE_TYPE_NAMES)};`,
    `export const KINDS = ${JSON.stringify(kinds, null, 2)};`,
    `export const KIND_IDS = ${JSON.stringify(ITEM_KINDS)};`,
    '// A Scene: the playground form people fly around (stored as a biome with form "scene"), with its own Scenes button.',
    `export const SCENE = ${JSON.stringify({ title: SCENE_NAMES.title, titles: SCENE_NAMES.titles, short: SCENE_SPEC.short, what: SCENE_SPEC.what, examples: SCENE_SPEC.examples, notHere: SCENE_SPEC.notHere, rule: SCENE_RULE }, null, 2)};`,
    '// The sorts of asset the library lists: models only. Engines, HUDs and Code Packs come inside a playground and are never listed by themselves.',
    `export const ASSET_TYPES = ${JSON.stringify(types, null, 2)};`,
    '// How big a playground can be: its files together, in bytes (platform/protocol/catalog.ts PLAYGROUND_MAX_TOTAL_BYTES).',
    `export const PLAYGROUND_MAX_TOTAL_BYTES = ${PLAYGROUND_MAX_TOTAL_BYTES};`,
    `export const SHOWN_WORKING = ${JSON.stringify({ maxVideoBytes: UPLOAD_LIMITS.maxVideoBytes, maxVideoSeconds: UPLOAD_LIMITS.maxVideoSeconds })};`,
    "export const kindOf = (it) => { const k = String(it?.kind ?? '').toLowerCase(); const t = it?.assetType; if (k === 'scene' || k === 'scenes') return { kind: 'biome', form: 'scene' }; if (k === 'biome' || k === 'playground') return it?.form === 'scene' ? { kind: 'biome', form: 'scene' } : { kind: 'biome' }; if (k === 'engine') return { kind: 'asset', assetType: 'engine' }; if (k === 'package' || k === 'codepack') return { kind: 'asset', assetType: 'codepack' }; return t && ASSET_TYPES[t] ? { kind: 'asset', assetType: t } : { kind: 'asset' }; };",
    `export const ONE_KIND = ${JSON.stringify(ONE_KIND_RULE)};`,
    '// How the one kind is picked, in order, and how composite items name their parts.',
    `export const DECISION = ${JSON.stringify(DECISION_STEPS)};`,
    `export const USES_RULE = ${JSON.stringify(USES_RULE)};`,
    '// Ladder with Links (platform/protocol/stages.ts): the stages, their badges, and the branch kinds.',
    `export const STAGES = ${JSON.stringify(STAGES, null, 2)};`,
    `export const STAGE_ORDER = ${JSON.stringify(STAGE_ORDER)};`,
    `export const LADDER = ${JSON.stringify(LADDER)};`,
    `export const CHECKUP = ${JSON.stringify({ text: CHECKUP_TEXT, about: CHECKUP_ABOUT })};`,
    `export const BRANCH_NAMES = ${JSON.stringify(BRANCH_NAMES, null, 2)};`,
    ''
  ].join('\n')
}

export const licenceName =(id: string): string => licenceById(id)?.name ?? id
