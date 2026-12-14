// The Evani upload rulebook: one machine-readable spec and one pure checker,
// used by Evani.App (the evani_publish tools, the How to upload panel) and by
// the server (which opens every uploaded bundle and checks it again), so the
// two can't drift. No Node imports: the window's bundle uses it too.
//
//   - detectKind() works out what a folder is (a biome, or an asset and its
//     sort: an engine, a Code Pack, models, textures, sounds or pictures) from
//     its files and evani.json, and for a biome whether it runs in a web page
//     (a playable demo) or needs installing (a video). It never guesses: when
//     it can't tell, it says why and what to add.
//   - checkUpload() returns blocks (refused) and warnings (saved, but kept out
//     of the library until fixed), each with a plain message and a fix, plus
//     a short checklist for the detected kind.
//   - Small readers for PNG, JPEG, WebP and GIF sizes, WAV, MP4 and WebM
//     lengths and glTF/GLB JSON; no libraries.
//
// Two kinds (catalog.ts), but four sets of rules inside: a biome, an engine
// asset, a Code Pack asset and an art asset (models, textures, sounds,
// pictures, fonts) each need different things. That inner sort is `Sort`.

import { ASSET_TYPE_NAMES, ASSET_TYPES, INCLUDE_TYPE_NAMES, isHudWord, ITEM_KINDS, KIND_NAMES, kindWordOf, licenceById, ONLY_BIOMES_AND_MODELS, ONLY_BIOMES_AND_MODELS_FIX, OPEN_LICENCE_CHOICES, parseAssetType, parseIncludeType, PLAYGROUND_DEFINITION, PLAYGROUND_MAX_TOTAL_BYTES, PLAYGROUND_MAX_TOTAL_MB, PLAYGROUND_SIZE_RULE, parsePlaygroundForm, PUBLISHABLE_ASSET_TYPES, readKind, readOneKind, SCENE_DEFINITION, SCENE_NAMES, UPLOAD_LIMITS, type AssetType, type IncludeType, type ItemKind, type PlaygroundForm } from './catalog.ts'
import { parseBranchKind } from './stages.ts'
import { checkOrigin, ORIGIN_QUESTION, readOrigin, type Origin, type OriginInput } from './origin.ts'
import { checkLoader, isLoaderSource, LOADER_FILE, LOADER_PLACEHOLDER, LOADER_RULE, LOADER_STEPS } from './biomeLoader.ts'

export { ASSET_TYPES, type AssetType }
export type Level = 'block' | 'warn'

// Which set of rules applies: a biome, an engine or Code Pack asset, or an art asset.
export type Sort = 'biome' | 'engine' | 'codepack' | 'art'
export const SORTS: readonly Sort[] = ['biome', 'engine', 'codepack', 'art']
export const sortOf = (kind: ItemKind | null | undefined, assetType?: AssetType): Sort | null =>
  !kind ? null : kind === 'biome' ? 'biome' : assetType === 'engine' ? 'engine' : assetType === 'codepack' ? 'codepack' : 'art'
// The kind and sort of asset a sort is.
export const kindOfSort = (s: Sort): { kind: ItemKind; assetType?: AssetType } =>
  s === 'biome' ? { kind: 'biome' } : s === 'engine' ? { kind: 'asset', assetType: 'engine' } : s === 'codepack' ? { kind: 'asset', assetType: 'codepack' } : { kind: 'asset' }
// "a biome", "an engine asset", "a Code Pack asset", "an asset"
const sortWithA = (s: Sort): string => kindWordOf(kindOfSort(s).kind, kindOfSort(s).assetType)

// How a biome is shown working: it runs in a web page (a playable demo), or it needs installing (a video).
export type Runs = 'browser' | 'install'

export const MANIFEST_FILE = 'evani.json'

// One file of an upload. `path` is as the bundle says it (not yet checked).
export interface UploadFile {
  path: string
  data: Uint8Array
}

// evani.json at the bundle root, filled in by Evani.App from the user's upload
// details (the folder's own evani.json first, then the details on top).
export interface UploadManifest {
  title: string
  tagline: string
  description: string
  kind?: ItemKind
  assetType?: AssetType
  version?: string
  licence: string
  tags: string[]
  credits: string[]
  rightsConfirmed?: boolean // assets: the creator made it or may share it
  runs?: Runs // a biome: "browser" (runs in a web page) or "install" (needs installing); worked out from the files when left out
  demo?: string // a browser biome: the page that starts it (index.html at the top when left out)
  video?: string // an install-based biome: the video of it running (an .mp4 or .webm in the folder)
  uses?: UseEntry[] // separate library items it is built from (a biome: the model assets it uses), by name or library link, each with an optional role
  includes?: IncludeEntry[] // a biome: the parts bundled inside its own folder (its engines, HUD, Code Packs, models), each with a name, a type, an optional path and role
  branch?: { of: string; kind: string } // a branch of another item: its link, id, @handle/slug or name, and "style" or "variant"
  origin?: OriginInput // your own work, or someone else's MIT work (with its original link and author); see origin.ts
  size?: string // old: a playground's world size. Still read if sent, then ignored: playgrounds have no size now (only a 40 MB limit on their files, catalog.ts PLAYGROUND_MAX_TOTAL_BYTES).
  freeRoam?: boolean // a biome: it supports Free roam (people roam it with no goals or timer). Every playground must say true; assets have none.
  form?: PlaygroundForm // a biome: 'scene' (a free-fly view of a place, listed under Scenes) or 'game' (a game example, the default). "kind": "scene" says it too.
}

// Free roam: "freeRoam": true in evani.json, or free_roam = true under [playground] in evani.toml (Evani.Dev games).
// The one place that reads the toml: a minimal line reader (no dependency), only the [playground] table, only free_roam and form.
export const EVANI_TOML_FILE = 'evani.toml'
export function freeRoamFromToml(text: string): boolean | undefined {
  // A toml boolean only: a quoted "true" is a string, so it doesn't count.
  const v = playgroundTomlValue(text, 'free_roam')
  if (!v || v.quoted) return undefined
  return v.value === 'true' ? true : v.value === 'false' ? false : undefined
}
// A Scene: form = "scene" under [playground] in evani.toml (Evani.Dev games), read by the same line reader.
export function formFromToml(text: string): PlaygroundForm | undefined {
  return parsePlaygroundForm(playgroundTomlValue(text, 'form')?.value)
}
// One key's plain value under [playground] (true, false, or a quoted or bare word); the last one wins.
function playgroundTomlValue(text: string, key: string): { value: string; quoted: boolean } | undefined {
  let inPlayground = false
  let said: { value: string; quoted: boolean } | undefined
  for (const rawLine of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, '').trim()
    if (!line || line.startsWith('#')) continue
    const table = /^\[\s*([^\]]*?)\s*\]$/.exec(line)
    if (table) {
      inPlayground = table[1].toLowerCase() === 'playground'
      continue
    }
    if (line.startsWith('[')) {
      inPlayground = false
      continue
    }
    if (!inPlayground) continue
    const kv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([A-Za-z0-9_-]+))$/.exec(line)
    if (kv && kv[1].toLowerCase() === key) said = { value: (kv[2] ?? kv[3] ?? kv[4] ?? '').toLowerCase(), quoted: kv[4] === undefined }
  }
  return said
}

// Things only one side knows.
export interface UploadFacts {
  links?: string[] // the app: links found in the folder
  packedBytes?: number // the packed bundle's size
  duplicateOf?: string // the server: an exact copy of this other item
  originDefault?: Origin // the item's stored answer (older items count as own work), used when the upload doesn't say
  shownIn?: number // older engines and Code Packs only: how many published playgrounds already use it (none can be published now)
}

export interface Problem {
  code: string
  level: Level
  message: string
  fix: string
  path?: string
}

export interface Detection {
  kind: ItemKind | null
  assetType?: AssetType
  sort?: Sort // which rules apply (set whenever kind is)
  because: string // "it has a scene file (scene.gltf) and 4 other files"
  fix?: string // when kind is null: what to add
  mix?: { what: string; split: string } // it carries another kind too: what, and how to split it
  choice?: { types: [AssetType, AssetType]; why: string } // kind is null: the uploader picks one of these two sorts of asset (the signs are weak or clash)
  // A biome: how it is shown working.
  runs?: Runs
  demo?: string // the page that starts it (browser)
  video?: string // the video of it running (install)
  screenshots?: string[] // pictures of it running, in screenshots/ (install; shown with or instead of the video)
  demoMissing?: string // evani.json names a demo page that isn't in the folder
  pages?: string[] // runs is unclear: the web pages it has (none at the top)
}

export interface ChecklistLine {
  id: string
  label: string
  state: 'pass' | 'warn' | 'block'
}

export interface UploadReport {
  detected: Detection
  kind: ItemKind | null // the kind the rules ran for (the detected one)
  sort: Sort | null // and which of the four sets of rules
  blocks: Problem[]
  warns: Problem[]
  checklist: ChecklistLine[]
  manifest: UploadManifest
  stats: { files: number; bytes: number }
}

// ---- The spec ----

export const LIMITS = {
  titleMin: 3,
  titleMax: 100,
  titleWarn: 60,
  taglineMax: 120,
  taglineWarn: 20,
  descriptionMin: 80,
  descriptionMax: 5000,
  tagsMin: 2,
  tagsMax: 8,
  tagMax: 24,
  creditsMax: 20,
  usesMax: 40,
  useRoleMax: 80, // a "uses" entry's role line: "the water"
  includesMax: 40, // a playground's "includes" list
  includeNameMax: 80, // an "includes" entry's name: "Destruction Engine"
  artPackModels: 3, // an art pack inside code: this many models, sounds or textures
  artPackSounds: 3,
  artPackTextures: 6,
  previewMinSide: 256,
  previewGoodSide: 512,
  previewMaxBytes: UPLOAD_LIMITS.maxImageBytes,
  maxBytes: UPLOAD_LIMITS.maxBytes,
  maxFiles: 5000,
  textureWarnPx: 4096,
  textureMaxPx: 8192,
  trianglesWarn: 100_000,
  trianglesMax: 1_000_000,
  soundMaxBytes: 25 * 1024 * 1024,
  soundWarnSeconds: 120,
  soundMaxSeconds: 300,
  videoMaxBytes: UPLOAD_LIMITS.maxVideoBytes,
  videoMaxSeconds: UPLOAD_LIMITS.maxVideoSeconds,
  secretScanBytes: 2 * 1024 * 1024,
  bombRatio: 200,
  bombMinBytes: 20 * 1024 * 1024
} as const

const MB = 1024 * 1024
// "3 or more models or sounds, or 6 or more textures"
export const ART_PACK_WORDS = `${LIMITS.artPackModels} or more models or sounds, or ${LIMITS.artPackTextures} or more textures`

export interface KindSpec {
  kind: ItemKind
  assetType?: AssetType // the sort of asset these rules are for
  sort: Sort
  label: string // "Biome", "Engine asset"
  short: string // a few words, for badges and filters: "A small interactive example you can play"
  what: string // the definition, in one or two plain sentences
  examples: string
  notHere: string // what doesn't belong in it, and where that goes instead
  needs: string[] // the How to upload lines for this kind
  fileTypes: string // what goes in, in words
  warnBytes: number // bigger than this: a warning
  maxBytes: number // bigger than this: refused
  layout: string[] // an example folder
}

const SHOWN_IN_BIOME = 'Shown working inside a playground: it is listed once at least one published playground lists it under “uses”. Until then it stays unlisted (publish a playground that shows it, and add it under uses).'
// What a biome carries inside its own folder, listed under "includes" (catalog.ts INCLUDE_TYPES).
export const INCLUDES_NEED =
  'An “includes” list in evani.json that names what is bundled inside it (its engines, HUD, Code Packs, models), each with a name, a type (engine, hud, codepack, model, texture, sound, image or other), the folder or file inside the playground, and a short role: "includes": [{"name": "Ocean Engine", "type": "engine", "path": "engine/", "role": "the water"}, {"name": "Score HUD", "type": "hud", "path": "hud/"}]. The playground’s page shows them as “Included in this playground”.'
export const INCLUDES_RULE =
  'A playground lists what it carries inside its own folder under “includes” (name, type, path, role): its engines, HUD, Code Packs and models. “uses” is only for separate model assets from the library.'
// Evani.commons asset versions (docs/evani-commons.md, protocol/commons.ts): the one other thing evani.app takes, widened
// by the owner's card answer on 2026-11-06 ("Yes, build it with the server check"; the Bible's REPO-09).
export const COMMONS_UPLOAD_RULE =
  'Evani.commons asset versions are the one other thing evani.app takes: only in their own package format (evani-commons/1), only from the Evani.commons tab’s Share card on your own click, and only when trusted AI models (Claude Opus 5.5 or newer, Claude Fable 5.1 or newer, OpenAI Sol 6.1 or newer, any OpenAI Astra) made it and scored it against the item’s locked reference picture, which its trust record says and Evani.App and Evani’s server both check. Anything else is your own version and stays in your project. Since 17 November 2026 the server no longer renders or scores a version itself; it shows the maker’s own pictures and the trusted score. An Evani.commons package can’t be published as a library item, and a library item can’t be sent as an Evani.commons version.'
export const COMMONS_UPLOAD_LINES = [
  'A re-pack (since 29 November 2026, the owner’s own decision): the same approved look made again on the current engine, so it fits in again after other blocks changed the same shared lines. Only the owner can start and send one, from his own account; its own files must be byte for byte the live version’s (Evani’s server checks this itself), it must score no lower than live with a trusted reviewer, it is never counted as a better version, there is one per live version, and it waits in his approval queue as “Same look, re-packed on the current engine”.',
  'The package: commons.json (the asset, its art style, the area, the reference and its prompt, the engine commit, the licence and the content hash), patch.diff (changes to the engine’s asset folders only, with no build scripts, binaries, links or code that reaches outside the asset), params.json, the maker’s round pictures, LICENSE (MIT) and README.md. Up to 12 MB.',
  'Official items are made by the owner with a locked reference prompt and picture; anyone can improve them. The Community area holds new assets and art styles people add; a new one needs the image generator’s untouched reference picture with its signed content credentials.',
  'Every certified version waits for the owner’s approval on the website, with its score beside the published one’s and who made and reviewed it; nothing goes live before he approves it. With nothing published, a first version is taken at any score. Each account gets 3 versions a day; an exact package already sent can’t be sent again.',
  'There is no automatic going live. The owner can put an earlier version back.',
  'Only the Workshop sends (since 29 November 2026, the owner’s own decision): Evani’s server takes a version only as a Workshop hand-in, a round with its receipt. The old way of sending, from an older Evani.App or anything else, is refused with “The old way of sending is retired: send from the Workshop.”',
]

// The one rule, in a sentence for the brief and the prompt note.
export const ONLY_RULE = `${ONLY_BIOMES_AND_MODELS} Engines, Code Packs, HUDs and loose textures, sounds or pictures are refused on their own: whoever wants one downloads the playground and takes out what they need.`
export const MAX_SCREENSHOTS = 8
const VIDEO_WORDS = `an MP4 or WebM video of it running (up to ${UPLOAD_LIMITS.maxVideoBytes / 1024 / 1024} MB and ${UPLOAD_LIMITS.maxVideoSeconds / 60} minutes, such as video.mp4)`

// The four sets of rules. Everything people and Claude read about the kinds
// (the How to upload panel, the website's filters and badges, the evani_* tool
// notes, docs/evani-upload-rules.md) is built from these lines.
export const SORT_SPECS: Record<Sort, KindSpec> = {
  biome: {
    kind: 'biome',
    sort: 'biome',
    label: 'Playground',
    short: 'A small interactive example you can play, roam around and make your own',
    what: `A small interactive example of what can be created with the Evani.dev engine and the Evani.app library, ready to play: its world, its rules and whatever runs them. Visitors can Play it as made, Free roam it (no goals, no timer) or Make it yours (get their own copy to change, then publish it as a new playground credited to the original). It is always shown working: one that runs in a web page has a playable demo on its page, and one that needs installing has a video. It can be up to ${PLAYGROUND_MAX_TOTAL_MB} MB in total.`,
    examples: 'a grassy meadow with a castle, a desert at golden hour, a forest clearing, a space station',
    notHere: 'Everything that runs it (its engines, HUD, Code Packs and scripts) stays inside the playground folder and is listed under “includes”: engines, HUDs and code are never published by themselves.',
    needs: [
      `Up to ${PLAYGROUND_MAX_TOTAL_MB} MB in total: the sum of all its files, uncompressed. Over that, the upload is refused: shrink textures or models, or remove unused files. There is no world size to pick.`,
      'A world file (scene.gltf, scene.glb, biome.json, or a game engine scene such as .tscn, .unity or .umap), or a web page that builds the world.',
      'Runs in a web page: index.html at the top of the folder (or "demo": "play/index.html" in evani.json). The site plays it on the item page in a safe frame, with mouse, touch and keyboard, and “Open playground preview” opens it in a new tab. Without it, it stays unlisted.',
      `The Evani loading screen on its demo page, installed before uploading: ${LOADER_STEPS} Without it, the upload is refused.`,
      `Needs installing (a game engine project or a desktop build): ${VIDEO_WORDS}, or screenshots of it running (PNG, JPEG or WebP in a screenshots/ folder at the top, up to ${MAX_SCREENSHOTS}, at least 512 pixels, up to 5 MB each), or both. “Open playground preview” shows them. Without either, it stays unlisted.`,
      'Every file the scene or the page points to must be in the folder (nothing loaded from the internet).',
      INCLUDES_NEED,
      'Model assets from the library that it uses go under “uses”, by name or library link, each with a short role: "uses": [{"ref": "Stone Castle Kit", "role": "the castle"}].',
      'Textures up to 4096 pixels and models up to 100,000 triangles keep it smooth.'
    ],
    fileTypes: 'a web page (with the Evani loading screen) or world files, models, textures, sounds, shaders, its own scripts, and a video or screenshots when it needs installing',
    warnBytes: PLAYGROUND_MAX_TOTAL_BYTES,
    maxBytes: PLAYGROUND_MAX_TOTAL_BYTES,
    layout: [
      'evani.json (with "freeRoam": true, "includes": [{"name": "Ocean Engine", "type": "engine", "path": "engine/", "role": "the water"}])',
      'preview.png',
      'README.md',
      'LICENSE',
      'index.html',
      'main.js',
      'engine/ocean.js',
      'hud/hud.js',
      'scene.glb',
      'models/castle.glb',
      'textures/ground.png',
      'sounds/wind.ogg'
    ]
  },
  engine: {
    kind: 'asset',
    assetType: 'engine',
    sort: 'engine',
    label: 'Engine (older items only)',
    short: 'A system that keeps running, every frame',
    what: 'An asset of the engine sort: a system that keeps running inside a project, simulating or rendering every frame. Just the engine code, plus a small example and docs. It is shown working inside a playground.',
    examples: 'a destruction engine, a physics engine, an ocean or water surface, a sky with weather, fire and smoke, a renderer',
    notHere: 'No full worlds and no art packs beyond tiny demo placeholders: a world is a playground, and art is its own asset.',
    needs: [
      'Code with an entry file that runs every frame: an update(dt), step(dt) or tick loop (or requestAnimationFrame, setAnimationLoop) that simulates or renders. engine.json at the top marks it too. A name that ends in “engine” is only a hint: with nothing else, the uploader is asked.',
      'A README with how to start (a “Getting started” or “Quick start” part), and a LICENSE file (both required).',
      'A version number such as 1.0.0 in evani.json ("version": "1.0.0").',
      'A small example or demo folder, and a docs folder or API notes (without them it stays unlisted).',
      SHOWN_IN_BIOME,
      'Under 50 MB is best; 300 MB and 5,000 files at most.'
    ],
    fileTypes: 'code, text, data, shaders, docs and a tiny demo',
    warnBytes: 50 * MB,
    maxBytes: 300 * MB,
    layout: ['evani.json (with "kind": "asset", "assetType": "engine", "version": "1.0.0")', 'engine.json', 'preview.png', 'README.md', 'LICENSE', 'package.json', 'src/core/index.js', 'src/physics/fracture.js', 'examples/demo/main.js', 'docs/api.md']
  },
  codepack: {
    kind: 'asset',
    assetType: 'codepack',
    sort: 'codepack',
    label: 'Code Pack (older items only)',
    short: 'A feature you add once and call when needed',
    what: 'An asset of the Code Pack sort: a ready-to-use feature in code that you add once and call when you need it, with nothing running every frame on its own. Just the code, plus a README that says how to add it. It is shown working inside a playground.',
    examples: 'multiplayer, a leaderboard, saving and loading, sign-in, an inventory, chat',
    notHere: 'No engine, world or art pack inside: each of those is its own item.',
    needs: [
      'Code that is called when needed (no per-frame loop of its own), with an entry file (index.js, main.py, package.json or similar). Having a package.json doesn’t decide it: what it does does.',
      'A README that says what it does and how to add it to a project (required).',
      `Just the feature: no engine, no world and no art pack (${ART_PACK_WORDS}) inside.`,
      SHOWN_IN_BIOME,
      'Under 20 MB is best; 200 MB and 5,000 files at most.'
    ],
    fileTypes: 'code, text, data and small pictures',
    warnBytes: 20 * MB,
    maxBytes: 200 * MB,
    layout: ['evani.json (with "kind": "asset", "assetType": "codepack")', 'preview.png', 'README.md', 'LICENSE', 'package.json', 'src/index.js', 'src/leaderboard.js']
  },
  art: {
    kind: 'asset',
    sort: 'art',
    label: 'Model asset (props and model packs)',
    short: 'A model or model pack, like a prop',
    what: 'One model, or a small pack of models of the same sort, that you drop into a project: a prop, a building, a creature, a vehicle. Its own textures, materials and animations go inside it. Just the files, plus the licence and a preview.',
    examples: 'the castle from a meadow playground, a set of rocks, a market stall, a stone wall kit',
    notHere: 'No code inside, and nothing but models (with their own textures and animations): engines, HUDs and code go inside the playground that uses them, and loose textures, sounds or pictures aren’t taken on their own.',
    needs: [
      'Models (glTF, GLB, OBJ or FBX), with their own textures, materials and animations. Textures, sounds or pictures on their own aren’t taken: put them inside the model or the playground that uses them.',
      'No code: a model asset with scripts inside is refused.',
      'You made it, or you have the right to share it (publishing confirms this).',
      'Textures up to 4096 pixels, models up to 100,000 triangles, sounds up to 2 minutes and 25 MB each.'
    ],
    fileTypes: 'models, with their own textures and animations',
    warnBytes: 50 * MB,
    maxBytes: 200 * MB,
    layout: ['evani.json (Evani.App writes this)', 'preview.png', 'README.md', 'LICENSE', 'castle.glb', 'textures/stone.png']
  }
}

// The two kinds people see. An asset is a model asset now: the one rule (catalog.ts ONLY_BIOMES_AND_MODELS).
export const KIND_SPECS: Record<ItemKind, KindSpec> = {
  biome: SORT_SPECS.biome,
  asset: {
    kind: 'asset',
    assetType: 'model',
    sort: 'art',
    label: 'Asset (models only)',
    short: 'A model or model pack, like a prop',
    what: 'A model, or a small pack of models: a prop, a building, a creature, a vehicle, with its own textures and animations. Models are the only assets Evani.app takes: engines, HUDs, Code Packs and loose textures, sounds or pictures are never published on their own.',
    examples: SORT_SPECS.art.examples,
    notHere: 'A small interactive example of what can be created with the Evani.dev engine and the Evani.app library is a playground. Engines, HUDs and code go inside the playground that uses them (listed under “includes”), and a model asset carries no code.',
    needs: SORT_SPECS.art.needs,
    fileTypes: SORT_SPECS.art.fileTypes,
    warnBytes: SORT_SPECS.art.warnBytes,
    maxBytes: SORT_SPECS.art.maxBytes,
    layout: SORT_SPECS.art.layout
  }
}

// A Scene: the playground form people fly around (catalog.ts PlaygroundForm; REPO-09, owner's ruling 2026-11-08).
// Stored as a biome with form 'scene', listed under its own Scenes button. It is a playground in every other way.
export const SCENE_RULE = `A scene is a playground in its Scene form: ${SCENE_DEFINITION}. Say so with "kind": "scene" in evani.json (or "form": "scene" next to "kind": "playground"; Evani.Dev games: form = "scene" under [playground] in evani.toml). It must run in a web page (index.html with the Evani loading screen), because it is flown around on its page: a scene shown only by a video, or one that needs installing, is refused. It must say "freeRoam": true (on a scene, Free roam is the flying camera: move, up and down, look). Its engine and code stay inside it, listed under “includes”, and it is up to ${PLAYGROUND_MAX_TOTAL_MB} MB in total, like any playground. A playground that says nothing stays a game example.`
export const SCENE_SPEC: KindSpec = {
  ...SORT_SPECS.biome,
  label: 'Scene',
  short: 'A place to fly around freely, like the sun, the moon or a meadow',
  what: `A playground in its Scene form: ${SCENE_DEFINITION}. Visitors Fly around it on its page (a flying camera: move, up and down, look) or Make it yours. It always runs in a web page with the Evani loading screen, and it can be up to ${PLAYGROUND_MAX_TOTAL_MB} MB in total.`,
  examples: 'the sun, the moon, a meadow at dawn, a coral reef, a nebula',
  notHere: 'A game with goals, rules or a score is a playground (a game example). A scene’s engine and code stay inside its folder, listed under “includes”; a scene shown only by a video, or one that needs installing, isn’t taken.',
  needs: [
    '"kind": "scene" in evani.json (or "form": "scene"; Evani.Dev games: form = "scene" under [playground] in evani.toml).',
    `Up to ${PLAYGROUND_MAX_TOTAL_MB} MB in total: the sum of all its files, uncompressed.`,
    'Runs in a web page: index.html at the top of the folder (or "demo": "play/index.html" in evani.json). A scene that only installs, or is shown only by a video, is refused.',
    `The Evani loading screen on its page, installed before uploading: ${LOADER_STEPS}`,
    '"freeRoam": true in evani.json: on a scene, Free roam is the flying camera (move, up and down, look), with no goals or timer.',
    'Every file the page points to must be in the folder (nothing loaded from the internet).',
    INCLUDES_NEED
  ],
  fileTypes: 'a web page (with the Evani loading screen), its engine and code, models, textures, sounds and shaders',
  layout: [
    'evani.json (with "kind": "scene", "freeRoam": true, "includes": [{"name": "Evani.Dev engine", "type": "engine", "path": "engine/"}])',
    'preview.png',
    'README.md',
    'LICENSE',
    'index.html',
    'evani-loader.js',
    'main.js',
    'engine/evani.js',
    'textures/surface.png'
  ]
}
// The forms a playground comes in, as the website and the docs show them (the game form is the playground itself).
export const FORM_SPECS: Record<PlaygroundForm, KindSpec> = { game: SORT_SPECS.biome, scene: SCENE_SPEC }

// The two-kind rule, and each kind in one line ("Biome: ... For example: ...
// ..."): what the prompt note, the tool notes and the guide say.
const ONE_KIND =
  `Two kinds only: a playground (${PLAYGROUND_DEFINITION}, with its engines, HUD and code inside; a game example, or a scene to fly around) or an asset (a model or model pack). One kind per item, chosen by what it does, never by which files it has (a package.json decides nothing).`
export const ONE_KIND_RULE = `${ONE_KIND} An engine, Code Pack, HUD or loose texture, sound or picture on its own is refused: put it inside the playground that uses it. Code inside a model asset is refused too.`
// How to pick the one kind, in order (the uploading AI states its pick with a one-line reason; the uploader confirms it on the card).
export const DECISION_STEPS = [
  `A small interactive example of what can be created with the Evani.dev engine and the Evani.app library: a playground. It must be shown working: a playable web demo (index.html, with the Evani loading screen) when it runs in a browser, or a video or screenshots when it needs installing. It is up to ${PLAYGROUND_MAX_TOTAL_MB} MB in total, with no world size to pick. Its engines, HUD and code stay inside it, listed under “includes”.`,
  'A place to fly around freely, with no goals (the sun, the moon, a meadow): a scene, the playground form listed under Scenes ("kind": "scene"). It must run in a web page with the Evani loading screen and say "freeRoam": true.',
  'A model or a pack of models (a prop, a building, a creature): an asset (models only).',
  'An engine, Code Pack, HUD, or textures, sounds or pictures on their own: not taken. Put it inside the playground that uses it, list it under that playground’s “includes”, and publish the playground.',
  'Still unsure: ask the uploader.'
]
export const DECISION_RULE = `Which kind, in order: ${DECISION_STEPS.map((s, i) => `${i + 1}. ${s}`).join(' ')}`
// What a biome carries goes under "includes"; separate model assets from the library go under "uses".
export const USES_RULE =
  `${INCLUDES_RULE} A “uses” entry is a reference with a short role (“Stone Castle Kit — the castle”), not a separate download and not a second kind. Use tags for a second fit.`
export const kindLine = (k: ItemKind): string => {
  const s = KIND_SPECS[k]
  return `${s.label}: ${s.what} For example: ${s.examples}. ${s.notHere}`
}
// The full version (tool notes) and the short one (the prompt note every session reads).
export const KINDS_IN_BRIEF = `What goes where. ${ONLY_RULE} ${ITEM_KINDS.map((k) => kindLine(k)).join(' ')} A playground that runs in a web page needs index.html (its playable demo); one that needs installing needs ${VIDEO_WORDS}, or screenshots in a screenshots/ folder. ${LOADER_RULE} ${PLAYGROUND_SIZE_RULE} ${SCENE_RULE} ${ONE_KIND_RULE} ${DECISION_RULE} ${USES_RULE}`
export const KINDS_SHORT =
  `What goes where: Evani.app takes two things only. Playground (${PLAYGROUND_DEFINITION}, e.g. a grassy meadow with a castle to explore, with its engines, HUD and code inside, listed under "includes"): one that runs in a browser needs a playable demo (index.html), one that needs installing a video (MP4 or WebM, up to 60 MB and 2 minutes) or screenshots (in screenshots/). Before uploading a web playground, install the Evani loading screen: download https://evani.app/evani-loader.js next to its index.html, change only its title line, and make <script src="evani-loader.js"></script> the first script in <head>. A playground is up to ${PLAYGROUND_MAX_TOTAL_MB} MB in total (all its files, uncompressed) and has no world size to pick; assets have their own limits. Scene: a playground people fly around with no goals (the sun, the moon, a meadow), "kind": "scene", listed under Scenes; it must run in a web page with the loading screen and say "freeRoam": true (video-only or install-only scenes are refused). Asset: models only (a prop or model pack). Engines, Code Packs, HUDs and loose textures or sounds are never published on their own: put them inside the playground that uses them. One kind per item, decided by what it does; if unsure, ask. Separate library models a playground uses go under "uses" with a role.`

interface Rule {
  level: Level | Partial<Record<Sort, Level>> // a missing sort: the rule doesn't apply
  message: string // {path} and {detail} are filled in
  fix: string
}

// Every check, by code. The checklist and the docs are built from these.
export const RULES: Record<string, Rule> = {
  // Always refused: unsafe or broken.
  'secret-file': { level: 'block', message: 'It contains a private file ({path}) that may hold passwords or keys.', fix: 'Delete it from the folder or move it out (keys belong in a .env file, which is never uploaded).' },
  'secret-text': { level: 'block', message: '{path} looks like it has a secret in it ({detail}).', fix: 'Take the secret out of the file and change it, since it may have been seen. Keep secrets in a .env file, which is never uploaded.' },
  executable: { level: 'block', message: 'It contains a program ({path}).', fix: 'Remove it. Evani items share source, art and sounds, never programs that run by themselves.' },
  'type-mismatch': { level: 'block', message: '{path} isn’t really a {detail} file: what’s inside doesn’t match its name.', fix: 'Save it again in the right format, or give it the right file ending.' },
  archive: { level: 'block', message: 'It contains a packed archive ({path}).', fix: 'Unpack it and include the files themselves, so people can see what’s inside.' },
  'commons-package': { level: 'block', message: 'This is an Evani.commons asset version ({path}), not a library item.', fix: 'Share it from the Evani.commons tab instead: it goes there only when a trusted model reviewed it against the certified prompt, and waits for the owner’s approval.' },
  'unsafe-path': { level: 'block', message: 'A file path ({path}) points outside the item’s folder or uses a name computers can’t save.', fix: 'Rename or move it so it sits inside the folder with a plain name.' },
  'path-clash': { level: 'block', message: 'Two files have the same name apart from capital letters ({path}).', fix: 'Rename one of them.' },
  link: { level: 'block', message: 'It contains a link or shortcut ({path}) that could point outside the folder.', fix: 'Replace the link with the real file, or remove it.' },
  bomb: { level: 'block', message: 'It unpacks to far more than its packed size ({detail}), which is how trick files work.', fix: 'Remove the file that is mostly empty or repeated.' },
  'manifest-bad': { level: 'block', message: 'evani.json isn’t valid JSON.', fix: 'Fix evani.json or delete it; Evani.App writes it for you.' },
  'branch-bad': {
    level: 'block',
    message: 'The branch isn’t right: {detail}',
    fix: 'Give the parent item’s library link (or id) and say "style" or "variant", as "branch": {"of": "https://evani.app/items/…", "kind": "style"} in evani.json, or leave it out.'
  },
  'origin-missing': {
    level: 'block',
    message: 'It doesn’t say whether this is your own work or someone else’s MIT work.',
    fix: `Ask: “${ORIGIN_QUESTION}” Then give origin "own", or origin "third-party-mit" with the original source link and the original author (in evani.json: "origin": {"type": "own"}).`
  },
  'origin-bad': { level: 'block', message: 'The answer to “own work or someone else’s MIT work” isn’t clear ({detail}).', fix: 'Say "own" for your own work, or "third-party-mit" for someone else’s MIT work.' },
  'origin-source': {
    level: 'block',
    message: 'Someone else’s MIT work needs a link to where it came from ({detail}).',
    fix: 'Give the original source as a web link that starts with https:// (its GitHub page, download page or website), as "source" in "origin".'
  },
  'origin-author': { level: 'block', message: 'Someone else’s MIT work needs the original author’s name ({detail}).', fix: 'Give the original author’s name or handle as "author" in "origin", so they are credited.' },
  'origin-licence': { level: 'block', message: 'Someone else’s MIT work has to be shared under the MIT licence ({detail}).', fix: 'Choose MIT as the licence, with the MIT text in the LICENSE file.' },
  // A playground has no world size, only a limit on the total size of its files (catalog.ts PLAYGROUND_MAX_TOTAL_BYTES).
  'playground-too-big': {
    level: { biome: 'block' },
    message: `This playground is {detail}; playgrounds can be up to ${PLAYGROUND_MAX_TOTAL_MB} MB in total (uncompressed).`,
    fix: `Shrink textures or models, or remove unused files, until all the files together are ${PLAYGROUND_MAX_TOTAL_MB} MB or less (measured uncompressed, as the sum of the file sizes).`
  },
  // Every playground supports Free roam: people roam it with no goals or timer.
  'free-roam-missing': {
    level: { biome: 'block' },
    message: 'This playground doesn’t say it supports Free roam. Every playground must let people roam around it with no goals or timer.',
    fix: 'Add "freeRoam": true to evani.json once the game supports it (Evani.Dev games: free_roam = true under [playground] in evani.toml). If it doesn’t support Free roam yet, add that mode first.'
  },
  // A Scene (the playground form people fly around) runs in a web page and declares its flying camera.
  'scene-needs-web': {
    level: { biome: 'block' },
    message: 'This scene {detail}. A scene is flown around on its page, so it must run in a web page: one shown only by a video, or one that needs installing, isn’t taken.',
    fix: 'Add index.html at the top of the folder (with the Evani loading screen) that opens the scene with a flying camera, or name the page in evani.json ("demo": "play/index.html"). If it can only be installed, publish it as a playground (a game example) instead.'
  },
  'scene-free-roam-missing': {
    level: { biome: 'block' },
    message: 'This scene doesn’t say "freeRoam": true. On a scene, Free roam is the main mode: people fly around it (move, up and down, look) with no goals or timer.',
    fix: 'Add a flying camera to the scene, then "freeRoam": true to evani.json (Evani.Dev games: free_roam = true under [playground] in evani.toml).'
  },
  'kind-unknown': { level: 'block', message: 'Evani can’t tell what this is: {detail}.', fix: 'Add the files the hint names, then check again.' },
  'kind-bad': {
    level: 'block',
    message: '{detail}',
    fix: `Give one kind only: "playground" (${PLAYGROUND_DEFINITION}, with its engines, HUD and code inside) or "asset" (a model or model pack), chosen by what it does. Put a second fit in the tags, and list what a playground carries inside it under "includes".`
  },
  // The one rule: Evani.app takes whole worlds (biomes) and models, nothing else.
  'kind-closed': { level: 'block', message: `${ONLY_BIOMES_AND_MODELS} {detail}`, fix: ONLY_BIOMES_AND_MODELS_FIX },
  'kind-choice': {
    level: 'block',
    message: 'It could be {detail}.',
    fix: 'Ask the uploader what it is. Engines and Code Packs aren’t taken on their own: put the code inside the playground that uses it and list it under that playground’s "includes".'
  },
  'kind-mismatch': { level: 'block', message: '{detail}.', fix: 'Publish it as the kind it is: change "kind" (and "assetType") in evani.json, or leave them out. If that item is already in the library, publish this as a new item instead, or change the files so they match.' },
  'mixed-kinds': { level: { codepack: 'warn', engine: 'warn', art: 'block' }, message: 'It mixes kinds: {detail}. An item is just one kind.', fix: 'Split it: {detail}' },
  duplicate: { level: 'block', message: 'This is an exact copy of an item already in the library ({detail}).', fix: 'Upload something of your own, or publish a new version of your own item instead.' },
  empty: { level: 'block', message: 'Its files are empty or almost empty.', fix: 'Add the real content.' },
  placeholder: { level: 'block', message: 'The {detail} is still placeholder text.', fix: 'Write real words about what it is.' },
  'too-big': { level: 'block', message: 'It’s too big ({detail}).', fix: 'Leave out what it doesn’t need, or make the files smaller.' },
  'too-many-files': { level: 'block', message: 'It has {detail} files; the most is 5,000.', fix: 'Leave out what it doesn’t need, such as build output or caches.' },
  'svg-script': { level: 'block', message: '{path} has code inside the picture.', fix: 'Save the picture again without scripts (any drawing app’s plain SVG export does this).' },
  // About it.
  'title-length': { level: 'block', message: 'The name must be 3 to 100 characters ({detail}).', fix: 'Give it a short, clear name.' },
  'title-long': { level: 'warn', message: 'The name is long ({detail} characters); lists cut names off after 60.', fix: 'Shorten the name.' },
  'tagline-missing': { level: 'block', message: 'There’s no tagline.', fix: 'Add one line (up to 120 characters) that says what it is.' },
  'tagline-bad': { level: 'block', message: 'The tagline must be one line of up to 120 characters ({detail}).', fix: 'Shorten it to one line.' },
  'tagline-short': { level: 'warn', message: 'The tagline is very short ({detail} characters).', fix: 'Say in one line what it is and what it’s for (20 characters or more).' },
  'description-short': { level: 'block', message: 'The description is too short ({detail} characters; at least 80).', fix: 'Write a few sentences: what it is, what’s in it and how to use it.' },
  'description-long': { level: 'block', message: 'The description is too long ({detail} characters; at most 5,000).', fix: 'Shorten it; put the details in the README.' },
  'tags-count': { level: 'block', message: 'It needs 2 to 8 tags ({detail}).', fix: 'Add a few words people would search for, such as "forest, trees, nature".' },
  'licence-unknown': { level: 'block', message: 'No licence was chosen ({detail}).', fix: `Choose ${OPEN_LICENCE_CHOICES} (MIT if unsure).` },
  'licence-closed': {
    level: 'block',
    message: 'The {detail} licence isn’t offered any more: everything shared on Evani must be usable by anyone for anything.',
    fix: `Choose ${OPEN_LICENCE_CHOICES} (MIT if unsure), and put that licence’s text in the LICENSE file.`
  },
  'rights-unconfirmed': { level: { art: 'block' }, message: 'It isn’t confirmed that you made this or may share it.', fix: 'Only publish art you made or have the right to share; publishing from Evani.App confirms it.' },
  // The preview picture.
  'preview-missing': { level: 'block', message: 'There’s no preview picture.', fix: 'Add preview.png (or .jpg or .webp) at the top of the folder, at least 512 pixels, square or 16:9.' },
  'preview-unreadable': { level: 'block', message: 'The preview picture ({path}) can’t be read.', fix: 'Save it again as a normal PNG, JPEG or WebP.' },
  'preview-big': { level: 'block', message: 'The preview picture is {detail}; the most is 5 MB.', fix: 'Save it smaller (1024 pixels is plenty).' },
  'preview-small': { level: 'block', message: 'The preview picture is too small ({detail}; at least 256 pixels on each side).', fix: 'Use a bigger picture, ideally 512 pixels or more.' },
  'preview-low': { level: 'warn', message: 'The preview picture is small ({detail}).', fix: 'Use 512 pixels or more on each side so it looks sharp.' },
  'preview-shape': { level: 'warn', message: 'The preview picture is an unusual shape ({detail}).', fix: 'Crop it square or 16:9 so it isn’t cut off in lists.' },
  // Notes and licence.
  'readme-missing': { level: { codepack: 'block', engine: 'block', biome: 'warn', art: 'warn' }, message: 'There’s no README.', fix: 'Add README.md: what it is, what’s inside and how to use it.' },
  'readme-no-start': { level: { engine: 'block' }, message: 'The README doesn’t say how to start.', fix: 'Add a "Getting started" (or "Quick start") part to README.md: how to install it and run a first example.' },
  'licence-file-missing': { level: { codepack: 'warn', engine: 'block', biome: 'warn', art: 'warn' }, message: 'There’s no LICENSE file.', fix: 'Add a LICENSE file with the {detail} licence text.' },
  'licence-mismatch': { level: 'block', message: 'The LICENSE file looks like {detail}.', fix: 'Choose the licence the LICENSE file has, or replace the LICENSE file.' },
  'licence-file-unclear': { level: 'warn', message: 'The LICENSE file doesn’t say clearly which licence it is.', fix: 'Use the standard {detail} licence text.' },
  // What's inside.
  big: { level: 'warn', message: 'It’s big ({detail}).', fix: 'Leave out what it doesn’t need, or make files smaller, so it downloads fast.' },
  'no-code': { level: { codepack: 'block', engine: 'block' }, message: 'It needs code, and this has none.', fix: 'Add the code files.' },
  'no-entry': { level: { codepack: 'warn', engine: 'block' }, message: 'There’s no entry file, so people won’t know where to start.', fix: 'Add index.js, main.py or a package.json with "main" (or similar).' },
  'version-missing': { level: { engine: 'block' }, message: 'An engine asset needs a version number like 1.0.0 in evani.json ({detail}).', fix: 'Add "version": "1.0.0" to evani.json at the top of the folder, and raise it with each release.' },
  'no-examples': { level: { engine: 'warn' }, message: 'There’s no example or demo folder.', fix: 'Add a small working example in examples/ (or demo/) that shows the engine running.' },
  'no-docs': { level: { engine: 'warn' }, message: 'There are no docs or API notes.', fix: 'Add a docs/ folder, or an API.md that lists the main parts and how to call them.' },
  'uses-missing': {
    level: { biome: 'warn' },
    message: 'It bundles {detail} but doesn’t say what it includes.',
    fix: 'List what is inside the playground under "includes" in evani.json, each with a name, a type and the folder it is in: "includes": [{"name": "Stone Castle", "type": "model", "path": "models/castle.glb"}, {"name": "Ocean Engine", "type": "engine", "path": "engine/", "role": "the water"}]. Model assets from the library go under "uses" instead.'
  },
  'includes-bad': {
    level: 'block',
    message: 'The "includes" list isn’t right: {detail}.',
    fix: 'Give each part a name (up to 80 characters), a type (engine, hud, codepack, model, texture, sound, image or other), the folder or file inside the playground where it is, and an optional short role: "includes": [{"name": "Ocean Engine", "type": "engine", "path": "engine/", "role": "the water"}]. Only a playground lists what it includes.'
  },
  'uses-bad': {
    level: 'block',
    message: 'The "uses" list isn’t right: {detail}.',
    fix: 'Give each part as a name or library link, with an optional short role of up to 80 characters: "uses": [{"ref": "Ocean Engine", "role": "the water"}, "Stone Castle Kit"].'
  },
  'no-scene': { level: { biome: 'block' }, message: 'A playground needs a world file or a web page that builds it, and this has neither.', fix: 'Add scene.gltf, scene.glb or biome.json (or your game engine’s scene file), or index.html at the top that builds the world.' },
  // Shown working: a biome that runs in a web page has a playable demo; one that needs installing has a video.
  'demo-missing': {
    level: { biome: 'warn' },
    message: 'It runs in a web page, but {detail}, so it can’t be played on its page.',
    fix: 'Add index.html at the top of the folder that starts the world (or name the page in evani.json: "demo": "play/index.html"). It stays unlisted until it can be played.'
  },
  'video-missing': {
    level: { biome: 'warn' },
    message: 'It needs installing, so it needs a video or screenshots of it running, and this has neither.',
    fix: `Add an MP4 or WebM video of it running (up to ${UPLOAD_LIMITS.maxVideoBytes / 1024 / 1024} MB and ${UPLOAD_LIMITS.maxVideoSeconds / 60} minutes), such as video.mp4 at the top of the folder, or screenshots of it running (PNG, JPEG or WebP) in a screenshots/ folder at the top. If it runs in a web page instead, add index.html that starts it. It stays unlisted until it has one.`
  },
  // Every web biome shows the standard Evani loading screen (biomeLoader.ts).
  'loader-missing': {
    level: { biome: 'block' },
    message: 'It runs in a web page but doesn’t show the Evani loading screen: {detail}.',
    fix: `Install the Evani loading screen before uploading: ${LOADER_STEPS}`
  },
  'loader-title': {
    level: { biome: 'block' },
    message: 'The Evani loading screen’s title isn’t set ({detail}).',
    fix: `In ${LOADER_FILE}, change only the title line, var EVANI_BIOME_TITLE = '${LOADER_PLACEHOLDER}', to the playground’s name. The @handle is filled in by evani.app.`
  },
  'screenshot-bad': {
    level: { biome: 'block' },
    message: '{path} can’t be used as a screenshot ({detail}).',
    fix: `Save it as a PNG, JPEG or WebP picture of at least 512 pixels on the short side and up to 5 MB, in the screenshots/ folder (up to ${MAX_SCREENSHOTS} are shown).`
  },
  'biome-runs-unclear': {
    level: { biome: 'block' },
    message: 'It has web pages ({detail}) but none at the top of the folder, so Evani can’t tell whether it runs in a browser or needs installing.',
    fix: 'Ask the uploader. If it runs in a web page, name the page that starts it ("demo": "{detail}" in evani.json) or move it to index.html at the top. If it needs installing, add a video of it running and set "runs": "install".'
  },
  'video-bad': { level: 'block', message: '{path} isn’t a video the site can play ({detail}).', fix: 'Save it as an MP4 (H.264) or WebM video.' },
  'video-big': { level: 'block', message: '{path} is too big a video ({detail}; at most 60 MB).', fix: 'Shorten it, or save it smaller (720p or 1080p is plenty).' },
  'video-long': { level: 'block', message: '{path} is too long ({detail}; at most 2 minutes).', fix: 'Cut it to the best 2 minutes or less.' },
  // Engines and Code Packs are shown working inside a biome.
  'showcase-missing': {
    level: { engine: 'warn', codepack: 'warn' },
    message: '{detail} is listed once a published playground shows it working, and no published playground uses this one yet.',
    fix: 'Publish a playground that shows it, and add it under uses (in that playground’s evani.json: "uses": [{"ref": "<this item’s name or library link>", "role": "what it does there"}]). It is listed as soon as that playground is.'
  },
  'broken-reference': { level: 'block', message: '{path} points to a file that isn’t there ({detail}).', fix: 'Add the missing file, or fix the name it points to.' },
  'external-reference': { level: 'block', message: '{path} loads a file from the internet ({detail}).', fix: 'Download that file into the folder and point to it there.' },
  'texture-big': { level: 'warn', message: '{path} is a very big picture ({detail}).', fix: 'Shrink it to 4096 pixels or less on the longest side.' },
  'texture-huge': { level: 'block', message: '{path} is too big a picture ({detail}; at most 8192 pixels).', fix: 'Shrink it to 4096 pixels or less on the longest side.' },
  'triangles-many': { level: 'warn', message: '{path} is a heavy model ({detail} triangles).', fix: 'Simplify it to 100,000 triangles or fewer so it runs smoothly.' },
  'triangles-huge': { level: 'block', message: '{path} is far too heavy ({detail} triangles; at most 1,000,000).', fix: 'Simplify it to 100,000 triangles or fewer.' },
  'sound-big': { level: 'block', message: '{path} is too big a sound file ({detail}; at most 25 MB).', fix: 'Save it as OGG or MP3, or shorten it.' },
  'sound-long': { level: 'warn', message: '{path} is long for a sound ({detail}).', fix: 'Keep sounds under 2 minutes; split longer music into its own asset.' },
  'sound-too-long': { level: 'block', message: '{path} is too long ({detail}; at most 5 minutes).', fix: 'Shorten it or split it.' }
}

// The checklist: 6 to 9 plain lines per kind, each covering some rule codes.
interface CheckSpec {
  id: string
  label: string
  codes: string[]
}

const ABOUT: CheckSpec = {
  id: 'about',
  label: 'A name, a one-line tagline, 2 to 8 tags and a description of 80+ characters',
  codes: ['title-length', 'title-long', 'tagline-missing', 'tagline-bad', 'tagline-short', 'description-short', 'description-long', 'tags-count', 'placeholder']
}
const PREVIEW: CheckSpec = { id: 'preview', label: 'A preview picture (preview.png, 512 px or more, square or 16:9)', codes: ['preview-missing', 'preview-unreadable', 'preview-big', 'preview-small', 'preview-low', 'preview-shape'] }
const README: CheckSpec = { id: 'readme', label: 'A README that says what it is and how to use it', codes: ['readme-missing'] }
const LICENCE: CheckSpec = {
  id: 'licence',
  label: 'An open licence (MIT, CC0, CC BY 4.0 or Apache-2.0), with a LICENSE file that matches it',
  codes: ['licence-unknown', 'licence-closed', 'licence-file-missing', 'licence-mismatch', 'licence-file-unclear']
}
const ORIGIN: CheckSpec = {
  id: 'origin',
  label: 'Your own work, or someone else’s MIT work with its original link and author',
  codes: ['origin-missing', 'origin-bad', 'origin-source', 'origin-author', 'origin-licence']
}
const SAFE: CheckSpec = {
  id: 'safe',
  label: 'Nothing private or unsafe: no keys, passwords, programs, archives or links',
  codes: ['secret-file', 'secret-text', 'executable', 'type-mismatch', 'archive', 'commons-package', 'unsafe-path', 'path-clash', 'link', 'bomb', 'manifest-bad', 'branch-bad', 'kind-bad', 'kind-closed', 'kind-unknown', 'kind-choice', 'kind-mismatch', 'uses-bad', 'includes-bad', 'duplicate', 'empty', 'svg-script']
}
const SIZE = ['big', 'too-big', 'too-many-files']
const HEAVY = ['texture-big', 'texture-huge', 'triangles-many', 'triangles-huge', 'sound-big', 'sound-long', 'sound-too-long', 'video-bad', 'video-big', 'video-long']

export const CHECKLISTS: Record<Sort | 'unknown', CheckSpec[]> = {
  codepack: [
    ABOUT,
    PREVIEW,
    README,
    LICENCE,
    ORIGIN,
    { id: 'code', label: 'Code with an entry file (index.js, main.py or package.json)', codes: ['no-code', 'no-entry'] },
    { id: 'one-kind', label: 'Just the feature’s code: no engine, world or art pack inside', codes: ['mixed-kinds'] },
    { id: 'showcase', label: 'Shown working inside a published playground that lists it under "uses"', codes: ['showcase-missing'] },
    { id: 'size', label: 'Under 20 MB and 5,000 files', codes: [...SIZE, ...HEAVY] },
    SAFE
  ],
  engine: [
    ABOUT,
    PREVIEW,
    { id: 'start', label: 'A README with how to start, and docs or API notes', codes: ['readme-missing', 'readme-no-start', 'no-docs'] },
    LICENCE,
    ORIGIN,
    { id: 'code', label: 'Code with an entry file, a version like 1.0.0 in evani.json, and an example or demo folder', codes: ['no-code', 'no-entry', 'version-missing', 'no-examples'] },
    { id: 'one-kind', label: 'Just the engine: no full world or art pack beyond a tiny demo', codes: ['mixed-kinds'] },
    { id: 'showcase', label: 'Shown working inside a published playground that lists it under "uses"', codes: ['showcase-missing'] },
    { id: 'size', label: 'Under 50 MB is best; 300 MB and 5,000 files at most', codes: [...SIZE, ...HEAVY] },
    SAFE
  ],
  biome: [
    ABOUT,
    PREVIEW,
    { id: 'scene', label: 'A world file or a web page that builds it, with every file it points to', codes: ['no-scene', 'broken-reference', 'external-reference'] },
    {
      id: 'shown',
      label: 'Shown working: a playable web page (index.html) with the Evani loading screen, or a video or screenshots if it needs installing',
      codes: ['demo-missing', 'video-missing', 'biome-runs-unclear', 'video-bad', 'video-big', 'video-long', 'loader-missing', 'loader-title', 'screenshot-bad', 'scene-needs-web']
    },
    { id: 'size', label: `Up to ${PLAYGROUND_MAX_TOTAL_MB} MB in total (all its files together, uncompressed)`, codes: ['playground-too-big'] },
    { id: 'free-roam', label: 'Free roam: it lets people roam around with no goals or timer, said as "freeRoam": true in evani.json (or free_roam = true under [playground] in evani.toml)', codes: ['free-roam-missing', 'scene-free-roam-missing'] },
    { id: 'uses', label: 'What it carries inside (its engines, HUD, Code Packs, models) listed under "includes"', codes: ['uses-missing', 'includes-bad'] },
    { id: 'weight', label: 'Textures up to 4096 px, models up to 100,000 triangles', codes: [...HEAVY, ...SIZE] },
    README,
    LICENCE,
    ORIGIN,
    SAFE
  ],
  art: [
    ABOUT,
    PREVIEW,
    { id: 'files', label: 'One sort of art, light enough to use: textures 4096 px, models 100k triangles, sounds 2 min', codes: [...HEAVY, ...SIZE, 'broken-reference', 'external-reference'] },
    { id: 'one-kind', label: 'Just models (with their textures and animations): no code inside', codes: ['mixed-kinds', 'kind-closed'] },
    { id: 'rights', label: 'You made it, or have the right to share it', codes: ['rights-unconfirmed'] },
    README,
    LICENCE,
    ORIGIN,
    SAFE
  ],
  unknown: [ABOUT, PREVIEW, LICENCE, ORIGIN, SAFE]
}

// ---- File types ----

const extOf = (p: string): string => {
  const name = baseName(p)
  const i = name.lastIndexOf('.')
  return i > 0 ? name.slice(i + 1).toLowerCase() : ''
}
const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1)
const dirOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
const set = (s: string) => new Set(s.split(' '))

const CODE = set('js mjs cjs ts tsx jsx mts cts py lua gd gdshader cs rs go java kt swift c h cpp hpp rb php sh ps1 html htm css scss less vue svelte glsl wgsl frag vert hlsl shader wasm')
const MODEL = set('gltf glb obj fbx stl ply dae 3ds blend usd usdz vox')
const TEXTURE_ONLY = set('ktx2 dds tga exr hdr basis')
const PICTURE = set('png jpg jpeg webp gif svg bmp avif')
const SOUND = set('wav mp3 ogg flac m4a aac opus')
const FONT = set('ttf otf woff woff2')
const VIDEO = set('mp4 webm m4v mov avi mkv wmv ogv')
const VIDEO_OK = set('mp4 webm') // what the site plays
const ENGINE_SCENE = set('tscn unity umap') // Godot, Unity and Unreal scenes: a project people install
const HTML = set('html htm')
const EXECUTABLE = set('exe dll msi msix scr com pif cpl sys drv ocx so dylib apk aab ipa dmg deb rpm appimage jar class')
const ARCHIVE = set('zip rar 7z tar gz tgz bz2 xz zst lz4 lzma cab iso')
const ZIP_BASED = set('docx xlsx pptx odt ods odp epub kra ora 3mf usdz')
const TEXT = set('md markdown txt rst json jsonc yml yaml toml ini cfg conf csv tsv xml svg gitignore gitattributes editorconfig env')
const ENTRY = /^(package\.json|pyproject\.toml|setup\.py|cargo\.toml|go\.mod|project\.godot|(index|main|mod|init|plugin|lib|app)\.(js|mjs|cjs|ts|tsx|jsx|py|lua|gd|rs|go|html|cs))$/i
const MANIFEST_ENTRY = /^(package\.json|pyproject\.toml|setup\.py|cargo\.toml|go\.mod|project\.godot)$/i
const README_NAME = /^readme(\.(md|markdown|txt|rst))?$/i
const LICENCE_NAME = /^(licen[cs]e|copying)(\.(md|markdown|txt))?$/i
const NOTE_NAME = /^(readme|licen[cs]e|copying|changelog|changes|notice|credits|authors|contributing|history)(\..*)?$/i
const PREVIEW_NAMES = ['preview.png', 'preview.jpg', 'preview.jpeg', 'preview.webp']
const SCENE_NAME = /(^|[._-])(scene|world|level|biome|map)([._-]|$)/i
const TEXTURE_HINT = /(^|\/)(textures?|materials?)\/|(albedo|basecolou?r|base_colou?r|diffuse|normal|rough|metal|occlusion|height|displacement|emissive|specular|_col|_nrm|_orm|_ao)[._-]?/i

const SECRET_NAME = /^(\.env(\.(?!example$|sample$|template$|dist$)[^/]*)?|.*\.(pem|key|p12|pfx|ppk|keystore|jks)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|\.npmrc|\.pypirc|\.git-credentials|\.netrc|\.htpasswd)$/i
const SECRET_TEXT: [RegExp, string][] = [
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS access key'],
  [/-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/, 'a private key'],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/, 'an Anthropic API key'],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]*[0-9][A-Za-z0-9_-]{30,}/, 'an OpenAI-style API key'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{22,}/, 'a GitHub token'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'a Google API key'],
  [/\b[rs]k_live_[0-9a-zA-Z]{20,}/, 'a Stripe live key']
]

type Role = 'meta' | 'note' | 'code' | 'scene' | 'model' | 'texture' | 'picture' | 'sound' | 'font' | 'video' | 'other'

function roleOf(p: string): Role {
  const name = baseName(p)
  const lower = p.toLowerCase()
  const ext = extOf(p)
  if (lower === MANIFEST_FILE || PREVIEW_NAMES.includes(lower)) return 'meta'
  if (NOTE_NAME.test(name)) return 'note'
  if (ext === 'md' || ext === 'markdown' || ext === 'txt' || ext === 'rst' || ext === 'pdf') return 'note'
  if (name.toLowerCase() === 'biome.json' || (ext === 'json' && SCENE_NAME.test(name.replace(/\.json$/i, '')))) return 'scene'
  if ((ext === 'gltf' || ext === 'glb') && SCENE_NAME.test(name.replace(/\.(gltf|glb)$/i, ''))) return 'scene'
  if (ENGINE_SCENE.has(ext)) return 'scene'
  if (VIDEO.has(ext)) return 'video'
  if (name.toLowerCase() === 'package.json' || ENTRY.test(name) || CODE.has(ext)) return 'code'
  if (MODEL.has(ext)) return 'model'
  if (TEXTURE_ONLY.has(ext)) return 'texture'
  if (PICTURE.has(ext)) return 'picture'
  if (SOUND.has(ext)) return 'sound'
  if (FONT.has(ext)) return 'font'
  return 'other'
}

// ---- Paths ----

// A safe relative path inside a bundle ('a/b.txt'), or null: no absolute
// paths, drive letters or other colons, no '.', '..' or empty parts, no
// control characters, no names Windows reserves, no trailing dots or spaces.
export function safeBundlePath(p: unknown): string | null {
  if (typeof p !== 'string' || !p || p.length > 400) return null
  if (/[\u0000-\u001f:*?"<>|]/.test(p)) return null
  if (p.startsWith('/') || p.startsWith('\\')) return null
  const parts = p.split(/[\\/]/)
  for (const s of parts) {
    if (!s || s === '.' || s === '..' || /[. ]$/.test(s)) return null
    if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i.test(s)) return null
  }
  return parts.join('/')
}

// ---- Small readers ----

const u16be = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1]
const u16le = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8)
const u24le = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)
const u32be = (b: Uint8Array, o: number) => ((b[o] << 24) >>> 0) + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3])
const u32le = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + ((b[o + 3] << 24) >>> 0)
const ascii = (b: Uint8Array, o: number, n: number): string => {
  let s = ''
  for (let i = o; i < o + n && i < b.length; i++) s += String.fromCharCode(b[i])
  return s
}
const decoder = new TextDecoder('utf-8')
const textOf = (b: Uint8Array): string => decoder.decode(b)

export type ImageFormat = 'png' | 'jpeg' | 'webp' | 'gif'

// The width and height of a PNG, JPEG, WebP or GIF, or null when it can't be read.
export function imageSize(b: Uint8Array): { format: ImageFormat; width: number; height: number } | null {
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 3) === 'PNG' && ascii(b, 12, 4) === 'IHDR') return ok('png', u32be(b, 16), u32be(b, 20))
  if (b.length >= 10 && ascii(b, 0, 4) === 'GIF8') return ok('gif', u16le(b, 6), u16le(b, 8))
  if (b.length >= 30 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') {
    const chunk = ascii(b, 12, 4)
    if (chunk === 'VP8 ' && b.length >= 30) return ok('webp', u16le(b, 26) & 0x3fff, u16le(b, 28) & 0x3fff)
    if (chunk === 'VP8L' && b.length >= 25) return ok('webp', 1 + (((b[22] & 0x3f) << 8) | b[21]), 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)))
    if (chunk === 'VP8X' && b.length >= 30) return ok('webp', 1 + u24le(b, 24), 1 + u24le(b, 27))
    return null
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let o = 2
    while (o + 9 < b.length) {
      if (b[o] !== 0xff) {
        o++
        continue
      }
      const marker = b[o + 1]
      if (marker === 0xff) {
        o++
        continue
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        o += 2
        continue
      }
      const len = u16be(b, o + 2)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return ok('jpeg', u16be(b, o + 7), u16be(b, o + 5))
      if (marker === 0xd9 || marker === 0xda || len < 2) return null
      o += 2 + len
    }
    return null
  }
  return null
  function ok(format: ImageFormat, width: number, height: number) {
    return width > 0 && height > 0 ? { format, width, height } : null
  }
}

// A WAV file's length in seconds, or null.
export function wavSeconds(b: Uint8Array): number | null {
  if (b.length < 12 || ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 4) !== 'WAVE') return null
  let o = 12
  let byteRate = 0
  while (o + 8 <= b.length) {
    const id = ascii(b, o, 4)
    const size = u32le(b, o + 4)
    if (id === 'fmt ' && o + 16 <= b.length) byteRate = u32le(b, o + 16)
    if (id === 'data') return byteRate > 0 ? size / byteRate : null
    o += 8 + size + (size % 2)
  }
  return null
}

// The JSON of a .gltf file or of a .glb file's first chunk, or null.
export function gltfJson(b: Uint8Array, ext: string): any {
  try {
    if (ext === 'glb') {
      if (b.length < 20 || ascii(b, 0, 4) !== 'glTF' || ascii(b, 16, 4) !== 'JSON') return null
      const len = u32le(b, 12)
      if (20 + len > b.length) return null
      return JSON.parse(textOf(b.subarray(20, 20 + len)))
    }
    const j = JSON.parse(textOf(b))
    return j && typeof j === 'object' && j.asset && typeof j.asset === 'object' ? j : null
  } catch {
    return null
  }
}

// Triangles across a glTF's meshes (each mesh counted once).
export function gltfTriangles(j: any): number {
  let n = 0
  const acc = Array.isArray(j?.accessors) ? j.accessors : []
  for (const m of Array.isArray(j?.meshes) ? j.meshes : []) {
    for (const p of Array.isArray(m?.primitives) ? m.primitives : []) {
      const mode = typeof p?.mode === 'number' ? p.mode : 4
      const count = Number(typeof p?.indices === 'number' ? acc[p.indices]?.count : acc[p?.attributes?.POSITION]?.count) || 0
      if (mode === 4) n += Math.floor(count / 3)
      else if (mode === 5 || mode === 6) n += Math.max(0, count - 2)
    }
  }
  return n
}

// An MP4's length in seconds (from moov/mvhd), or null.
export function mp4Seconds(b: Uint8Array): number | null {
  const box = (from: number, to: number, want: string): { start: number; end: number } | null => {
    let o = from
    for (let n = 0; o + 8 <= to && n < 10_000; n++) {
      let size = u32be(b, o)
      let head = 8
      if (size === 1) {
        if (o + 16 > to) return null
        size = u32be(b, o + 8) * 2 ** 32 + u32be(b, o + 12)
        head = 16
      } else if (size === 0) size = to - o
      if (size < head) return null
      if (ascii(b, o + 4, 4) === want) return { start: o + head, end: Math.min(to, o + size) }
      o += size
    }
    return null
  }
  if (b.length < 16 || ascii(b, 4, 4) !== 'ftyp') return null
  const moov = box(0, b.length, 'moov')
  const mvhd = moov && box(moov.start, moov.end, 'mvhd')
  if (!mvhd) return null
  const o = mvhd.start
  const v1 = b[o] === 1
  const scaleAt = o + (v1 ? 20 : 12)
  if (scaleAt + (v1 ? 12 : 8) > mvhd.end) return null
  const scale = u32be(b, scaleAt)
  const dur = v1 ? u32be(b, scaleAt + 4) * 2 ** 32 + u32be(b, scaleAt + 8) : u32be(b, scaleAt + 4)
  return scale > 0 && dur > 0 && dur !== 0xffffffff ? dur / scale : null
}

// A WebM (Matroska) file's length in seconds (Segment > Info > Duration), or null.
export function webmSeconds(b: Uint8Array): number | null {
  // An element id or size: a variable-length number; ids keep their marker bit, sizes drop it.
  const vint = (o: number, keep: boolean): { v: number; n: number; unknown: boolean } | null => {
    if (o >= b.length) return null
    const first = b[o]
    let n = 1
    while (n <= 8 && !(first & (0x80 >> (n - 1)))) n++
    if (n > 8 || o + n > b.length) return null
    let v = keep ? first : first & (0xff >> n)
    let allOnes = v === (0xff >> n)
    for (let i = 1; i < n; i++) {
      v = v * 256 + b[o + i]
      if (b[o + i] !== 0xff) allOnes = false
    }
    return { v, n, unknown: !keep && allOnes }
  }
  const children = (from: number, to: number, visit: (id: number, start: number, end: number) => boolean | void): void => {
    let o = from
    for (let k = 0; o < to && k < 10_000; k++) {
      const id = vint(o, true)
      const size = id && vint(o + id.n, false)
      if (!id || !size) return
      const start = o + id.n + size.n
      const end = size.unknown ? to : Math.min(to, start + size.v)
      if (visit(id.v, start, end)) return
      o = end
    }
  }
  if (b.length < 4 || b[0] !== 0x1a || b[1] !== 0x45 || b[2] !== 0xdf || b[3] !== 0xa3) return null
  let scale = 1_000_000
  let duration: number | null = null
  children(0, b.length, (id, start, end) => {
    if (id !== 0x18538067) return // Segment
    children(start, end, (cid, cs, ce) => {
      if (cid !== 0x1549a966) return // Info
      children(cs, ce, (iid, is, ie) => {
        const view = new DataView(b.buffer, b.byteOffset + is, ie - is)
        if (iid === 0x2ad7b1) {
          let v = 0
          for (let i = is; i < ie; i++) v = v * 256 + b[i]
          if (v > 0) scale = v
        } else if (iid === 0x4489) duration = ie - is === 4 ? view.getFloat32(0) : ie - is === 8 ? view.getFloat64(0) : null
      })
      return true
    })
    return true
  })
  return duration !== null && Number.isFinite(duration) && duration > 0 ? (duration * scale) / 1e9 : null
}

const isExecutableBytes = (b: Uint8Array): boolean => {
  if (b.length >= 64 && b[0] === 0x4d && b[1] === 0x5a) {
    const pe = u32le(b, 0x3c)
    if (pe > 0 && pe + 4 <= b.length && ascii(b, pe, 4) === 'PE\u0000\u0000') return true
  }
  if (b.length >= 4 && b[0] === 0x7f && ascii(b, 1, 3) === 'ELF') return true
  if (b.length >= 4) {
    const m = u32be(b, 0)
    if (m === 0xfeedface || m === 0xfeedfacf || m === 0xcefaedfe || m === 0xcffaedfe) return true
  }
  return false
}

const archiveBytes = (b: Uint8Array): boolean =>
  (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 3 && b[3] === 4) ||
  (b.length >= 6 && ascii(b, 0, 4) === 'Rar!') ||
  (b.length >= 6 && b[0] === 0x37 && b[1] === 0x7a && b[2] === 0xbc && b[3] === 0xaf) ||
  (b.length >= 3 && b[0] === 0x1f && b[1] === 0x8b && b[2] === 8) ||
  (b.length >= 6 && b[0] === 0xfd && ascii(b, 1, 4) === '7zXZ')

// What a file's ending promises, and whether its bytes keep the promise.
const CONTENT: Record<string, [string, (b: Uint8Array) => boolean]> = {
  png: ['PNG', (b) => b.length >= 8 && b[0] === 0x89 && ascii(b, 1, 3) === 'PNG'],
  jpg: ['JPEG', (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  jpeg: ['JPEG', (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  webp: ['WebP', (b) => b.length >= 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP'],
  gif: ['GIF', (b) => ascii(b, 0, 4) === 'GIF8'],
  bmp: ['BMP', (b) => ascii(b, 0, 2) === 'BM'],
  wav: ['WAV', (b) => b.length >= 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WAVE'],
  ogg: ['OGG', (b) => ascii(b, 0, 4) === 'OggS'],
  opus: ['Opus', (b) => ascii(b, 0, 4) === 'OggS'],
  flac: ['FLAC', (b) => ascii(b, 0, 4) === 'fLaC'],
  mp3: ['MP3', (b) => ascii(b, 0, 3) === 'ID3' || (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0)],
  m4a: ['M4A', (b) => ascii(b, 4, 4) === 'ftyp'],
  mp4: ['MP4', (b) => ascii(b, 4, 4) === 'ftyp'],
  webm: ['WebM', (b) => b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3],
  glb: ['GLB', (b) => ascii(b, 0, 4) === 'glTF'],
  gltf: ['glTF', (b) => gltfJson(b, 'gltf') !== null],
  ktx2: ['KTX2', (b) => b.length >= 12 && b[0] === 0xab && ascii(b, 1, 6) === 'KTX 20'],
  svg: ['SVG', (b) => /<svg[\s>]/i.test(textOf(b.subarray(0, 64 * 1024)))]
}

const looksText = (p: string, b: Uint8Array): boolean => {
  if (TEXT.has(extOf(p)) || CODE.has(extOf(p)) || NOTE_NAME.test(baseName(p))) return true
  const n = Math.min(b.length, 8000)
  for (let i = 0; i < n; i++) if (b[i] === 0) return false
  return !PICTURE.has(extOf(p)) && !SOUND.has(extOf(p)) && !MODEL.has(extOf(p))
}

// ---- What is it? ----

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const listNames = (paths: string[], max = 3) => paths.slice(0, max).map(baseName).join(', ') + (paths.length > max ? ` and ${paths.length - max} more` : '')

const HOW_TO_TELL =
  'add a scene file such as scene.glb or biome.json, or index.html that builds the world (a playground), or models with their textures and sounds (a model asset). Code on its own (an engine, a Code Pack, a HUD) isn’t taken: put it inside the playground that uses it'

const ENGINE_MARKER = /^engine\.(json|config\.[a-z0-9]+)$/i // at the top of the folder
const ENGINE_LAYOUT = /^src\/(core|runtime|renderer|render|rendering|engine|physics|simulation|ecs)\//i
const ENGINE_NAME = /(^|[\s_.-])engine$/i // "Destruction Engine", "destruction-engine"
const DEMO_FOLDER = /^(examples?|demos?)\//i
const SHADER = set('glsl wgsl frag vert hlsl shader gdshader')
const ENGINE_OR_PACK = 'Ask the uploader: if it keeps running every frame (simulating or rendering), it is an engine asset ("kind": "asset", "assetType": "engine" in evani.json, or engine.json at the top); if it is called when needed, it is a Code Pack asset ("assetType": "codepack")'
const START_HEADING = /getting started|get started|quick ?start|how to (start|run|use)|first steps|usage|installation|install\b/i
const SEMVER = /^v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/
const DOCS_PATH = /^(docs?|api|reference)\/|^api(\.(md|markdown|txt|html))?$/i

// ---- What the code does (the decision rule's "runs every frame" vs "called when needed") ----

// Main code only: not examples, demos, viewers, command-line tools, tests, build output or other people's libraries.
const MAIN_SKIP = /(^|\/)(examples?|demos?|viewers?|bin|scripts|tools|dist|build|out|node_modules|tests?|__tests__|spec|vendor|third[_-]?party)\/|\.(test|spec)\.[a-z]+$/i
const SCAN_FILE_BYTES = 512 * 1024
const SCAN_TOTAL_BYTES = 4 * MB
const SCAN_FILES = 400
// A per-frame loop: update(dt), step(delta), tick(t), requestAnimationFrame, setAnimationLoop, Godot's _process, Unity's Update().
const LOOP_SIGNS: [RegExp, (m: RegExpExecArray) => string][] = [
  [/\b(update|tick|step|advance|simulate|integrate)\s*\(\s*(?:&?(?:mut\s+)?self\s*,\s*)?(dt|delta|deltaTime|deltaSeconds|elapsed|time|t|h|now|ms)\s*[):=]/,(m) => `${m[1]}(${m[2]})`],
  [/\b(requestAnimationFrame|setAnimationLoop|onBeforeRender|runRenderLoop|registerBeforeRender|useFrame|_physics_process|_process)\s*\(/, (m) => m[1]],
  [/\bvoid\s+(Update|FixedUpdate|LateUpdate)\s*\(\s*\)/, (m) => `${m[1]}()`],
  [/\bticker\.add\s*\(/, () => 'ticker.add']
]
const SIM_WORDS =
  /\b(gravity|velocity|velocities|acceleration|rigid ?bod(?:y|ies)|collisions?|fracture[sd]?|debris|shatter(?:s|ed)?|particles?|buoyancy|waves?|swell|foam|fluid|viscosity|springs?|damping|solver|physics|wind|turbulence|combustion|flames?|smoke|embers?|erosion|weather|clouds?|atmosphere|scattering|time ?of ?day)\b/gi
const RENDER_SIGN =
  /\b(ShaderMaterial|RawShaderMaterial|\w*NodeMaterial|fragmentShader|vertexShader|WebGLRenderer|WebGPURenderer|WebGLRenderTarget|createRenderPipeline|gl_FragColor|onBeforeCompile|drawArrays|drawElements)\b|getContext\(\s*['"]webgl/
// Three.js shading language's uniform() (not Python's random.uniform).
const TSL_UNIFORM = /(?<![.\w])uniform\s*\(/
const JS_LIKE = set('js mjs cjs ts tsx jsx mts cts')
// Called when needed, and so a clash with a loop: talks to a server or signs in (saving settings doesn't count).
const ON_DEMAND_SIGN = /\b(WebSocket|signIn\w*|signOut|login|logout|getIdToken|submitScore|XMLHttpRequest)\b|fetch\(\s*['"`]https?:/
type Hit = { what: string; path: string }

export function codeSignals(files: { path: string; data?: Uint8Array }[]): { loop?: Hit; sim: string[]; render?: Hit; onDemand?: Hit } {
  const out: { loop?: Hit; sim: string[]; render?: Hit; onDemand?: Hit } = { sim: [] }
  let total = 0
  let n = 0
  for (const f of files) {
    const p = f.path.replace(/\\/g, '/')
    if (MAIN_SKIP.test(p) || !f.data || !CODE.has(extOf(p))) continue
    if (SHADER.has(extOf(p))) {
      out.render ??= { what: `a ${extOf(p)} shader`, path: p }
      continue
    }
    if (n++ >= SCAN_FILES || total >= SCAN_TOTAL_BYTES) break
    const b = f.data.subarray(0, SCAN_FILE_BYTES)
    total += b.length
    const t = textOf(b)
    // The Evani loading screen (its logo's spring, its frame loop) is the platform's own, not the item's code.
    if (p.split('/').pop() === LOADER_FILE && isLoaderSource(t)) continue
    if (!out.loop)
      for (const [re, label] of LOOP_SIGNS) {
        const m = re.exec(t)
        if (m) {
          out.loop = { what: label(m), path: p }
          break
        }
      }
    if (out.sim.length < 3)
      for (const m of t.matchAll(SIM_WORDS)) {
        const w = m[1].toLowerCase().replace(/\s+/g, ' ')
        if (!out.sim.some((x) => x.replace(/s$/, '') === w.replace(/s$/, ''))) out.sim.push(w)
        if (out.sim.length >= 3) break
      }
    if (!out.render) {
      const m = RENDER_SIGN.exec(t)
      if (m) out.render = { what: m[1] ?? 'a WebGL context', path: p }
      else if (JS_LIKE.has(extOf(p)) && TSL_UNIFORM.test(t)) out.render = { what: 'uniform()', path: p }
    }
    if (!out.onDemand) {
      const m = ON_DEMAND_SIGN.exec(t)
      if (m) out.onDemand = { what: m[1] ?? 'fetch to a server', path: p }
    }
  }
  return out
}

// The name an item's parts could go out under: "Destruction Engine" -> "Destruction".
const baseTitle = (title: string): string => {
  const t = title.replace(/\s+/g, ' ').trim()
  return t.replace(/\s+(engine|kit|code ?pack|pack|biome|world|scene|assets?|models?|art)$/i, '').trim() || t || 'Your item'
}
const named = (name: string, s: Sort) => `“${name}” (${sortWithA(s)})`

// ---- How a biome is shown working ----

const ROOT_PAGE = /^index\.html?$/i
const VIDEO_NAME = /(^|[/._-])(video|demo|trailer|gameplay|showcase|playthrough)([._-]|$)/i
const PAGE_SKIP = /(^|\/)(node_modules|vendor|third[_-]?party|docs?|addons|plugins)\//i
const cleanRel = (p: string): string => p.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '')

// Pictures of an installed biome running: PNG, JPEG or WebP in screenshots/ at the top, in name order, the first few.
const SHOT_DIR = /^screenshots\//i
const SHOT_EXT = set('png jpg jpeg webp')
export const screenshotsOf = (paths: string[]): string[] =>
  paths.filter((p) => SHOT_DIR.test(p) && SHOT_EXT.has(extOf(p))).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).slice(0, MAX_SCREENSHOTS)

// A biome runs in a web page (the page that starts it: the one evani.json
// names, else index.html at the top) or needs installing (a video of it
// running). Web pages with none at the top and no video leave it unclear.
export function biomeShown(
  paths: string[],
  m?: { runs?: Runs; demo?: string; video?: string }
): { runs?: Runs; demo?: string; video?: string; screenshots?: string[]; demoMissing?: string; pages?: string[] } {
  const lower = new Map(paths.map((p) => [p.toLowerCase(), p]))
  let demo: string | undefined
  let demoMissing: string | undefined
  if (m?.demo) {
    const hit = lower.get(cleanRel(m.demo).toLowerCase())
    if (hit && HTML.has(extOf(hit))) demo = hit
    else demoMissing = cleanRel(m.demo).slice(0, 120)
  } else demo = paths.find((p) => ROOT_PAGE.test(p))
  const vids = paths.filter((p) => roleOf(p) === 'video')
  let video = m?.video ? lower.get(cleanRel(m.video).toLowerCase()) : undefined
  if (video && roleOf(video) !== 'video') video = undefined
  if (!video) {
    const ok = vids.filter((p) => VIDEO_OK.has(extOf(p)))
    const pool = ok.length ? ok : vids
    video = pool.find((p) => !p.includes('/') && VIDEO_NAME.test(p)) ?? pool.find((p) => !p.includes('/')) ?? pool.find((p) => VIDEO_NAME.test(p)) ?? pool[0]
  }
  const pages = paths.filter((p) => HTML.has(extOf(p)) && !PAGE_SKIP.test(p))
  const shots = screenshotsOf(paths)
  const out = (runs: Runs | undefined) => ({
    ...(runs ? { runs } : {}),
    ...(runs === 'browser' && demo ? { demo } : {}),
    ...(runs === 'browser' && demoMissing ? { demoMissing } : {}),
    ...(runs === 'install' && video ? { video } : {}),
    ...(runs === 'install' && shots.length ? { screenshots: shots } : {}),
    ...(!runs ? { pages: pages.slice(0, 5) } : {})
  })
  if (m?.runs === 'browser' || m?.runs === 'install') return out(m.runs)
  if (demo || demoMissing) return out('browser')
  if (video) return out('install')
  if (pages.length) return out(undefined)
  return out('install')
}

// What a set of files is. evani.json's "kind" or "assetType" only settles a
// tie the files leave open; otherwise the files decide. An item is one kind: a
// folder that carries a second kind gets `mix` (what, and how to split it).
export function detectKind(
  files: { path: string; size?: number; data?: Uint8Array }[],
  manifest?: Partial<Pick<UploadManifest, 'kind' | 'assetType' | 'title' | 'runs' | 'demo' | 'video'>>
): Detection {
  const by: Record<Role, string[]> = { meta: [], note: [], code: [], scene: [], model: [], texture: [], picture: [], sound: [], font: [], video: [], other: [] }
  for (const f of files) {
    const p = f.path.replace(/\\/g, '/')
    by[roleOf(p)].push(p)
  }
  // What evani.json (or the item) says: a biome, an engine or Code Pack asset, or an asset (art, or no sort said).
  const sk = manifest?.kind && ITEM_KINDS.includes(manifest.kind) ? manifest.kind : undefined
  const st = manifest?.assetType
  const stated: Sort | 'asset' | undefined =
    sk === 'biome' ? 'biome' : st === 'engine' || st === 'codepack' ? (sk === 'asset' || !sk ? st : undefined) : sk === 'asset' ? 'asset' : undefined
  const paths = files.map((f) => f.path.replace(/\\/g, '/'))
  const main = (list: string[]) => list.filter((p) => !DEMO_FOLDER.test(p)) // outside examples/ and demo/
  // Code that makes it code: not shaders (materials use those), not the demo.
  const code = main(by.code).filter((p) => !SHADER.has(extOf(p)))
  const scenes = main(by.scene)
  const models = main(by.model)
  const sounds = main(by.sound)
  const textures = main([...by.texture, ...by.picture.filter((p) => TEXTURE_HINT.test(p))])
  const media = by.model.length + by.texture.length + by.picture.length + by.sound.length
  const readme = files.some((f) => README_NAME.test(f.path))
  const entry = by.code.find((p) => ENTRY.test(baseName(p)) && !p.includes('/')) ?? by.code.find((p) => ENTRY.test(baseName(p)))
  const title = (manifest?.title ?? '').trim()
  const base = baseTitle(title)
  const shown = biomeShown(paths, manifest)
  const biome = (because: string): Detection => ({ kind: 'biome', sort: 'biome', because, ...shown })
  const asset = (s: 'engine' | 'codepack', because: string, mix?: Detection['mix']): Detection => ({ kind: 'asset', assetType: s, sort: s, because, ...(mix ? { mix } : {}) })

  // The engine's signs: engine.json, a name that says engine, or an engine's layout with a demo.
  const marker = paths.find((p) => !p.includes('/') && ENGINE_MARKER.test(p))
  const layout = code.find((p) => ENGINE_LAYOUT.test(p))
  const demo = paths.find((p) => DEMO_FOLDER.test(p))
  let pkgName = ''
  const pkg = files.find((f) => f.path.toLowerCase() === 'package.json')
  if (pkg?.data && pkg.data.length < 256 * 1024) {
    try {
      const j = JSON.parse(textOf(pkg.data))
      if (typeof j?.name === 'string') pkgName = j.name.replace(/^@[^/]+\//, '')
    } catch {
      /* not ours to judge here */
    }
  }
  const nameSays = [title, pkgName].find((n) => n && ENGINE_NAME.test(n.trim()))

  // The decision rule for code: an engine runs every frame (simulating or
  // rendering); a Code Pack is called when needed. What the code does decides,
  // never package.json or the code files alone. Strong signs make it an engine;
  // weak or clashing signs leave the choice to the uploader (`choice`), which a
  // stated sort (theirs, evani.json's or the item's) among the two settles.
  const sig = codeSignals(files)
  const where = (h: { what: string; path: string }) => `${h.what} in ${baseName(h.path)}`
  const runs = sig.loop ? `it runs every frame (${where(sig.loop)})` : ''
  const does = [sig.sim.length ? `simulates (${sig.sim.join(', ')})` : '', sig.render ? `renders (${where(sig.render)})` : ''].filter(Boolean).join(' and ')
  const onDemand = sig.onDemand ? `it is also called when needed (${where(sig.onDemand)}), like a Code Pack` : ''
  const engineSign = marker
    ? `it has ${marker} at the top`
    : sig.loop && does && !sig.onDemand
      ? `${runs} and ${does}`
      : ''
  // Weak or clashing: why it could be either.
  const weak: string[] = []
  if (!engineSign && code.length) {
    if (sig.loop && does && sig.onDemand) weak.push(`${runs} and ${does}, like an engine, but ${onDemand}`)
    else if (sig.loop) weak.push(`${runs} but it doesn’t simulate or render anything there`)
    else if (sig.render) weak.push(`its code ${does} but has no per-frame loop`)
    if (nameSays) weak.push(`its name (“${nameSays}”) says engine`)
    if (layout) weak.push(`its code is laid out like an engine (${layout.split('/').slice(0, 2).join('/')})${demo ? ` with an examples or demo folder (${demo.split('/')[0]})` : ''}`)
  }
  const choiceWhy = weak.length ? `${weak.join('; ')}. It could be an engine (runs every frame) or a Code Pack (called when needed)` : ''
  // A stated sort settles a choice between the two; an engine said with no sign of a loop is taken at its word.
  const settled: 'engine' | 'codepack' | undefined = code.length && !engineSign && (stated === 'engine' || (choiceWhy && stated === 'codepack')) ? stated : undefined
  const settledWhy = settled
    ? `${weak.length ? weak.join('; ') : `no per-frame loop was found in its code (${plural(code.length, 'file')})`}, and it is marked as ${sortWithA(settled)}`
    : ''

  // A world, or an art pack, carried by code.
  const artPack = models.length >= LIMITS.artPackModels ? 'models' : sounds.length >= LIMITS.artPackSounds ? 'sounds' : textures.length >= LIMITS.artPackTextures ? 'textures' : ''
  const artFiles = artPack === 'models' ? models : artPack === 'sounds' ? sounds : textures
  const carried = (k: 'engine' | 'codepack'): Detection['mix'] => {
    const what = k === 'engine' ? 'an engine' : 'a Code Pack'
    const keep = `“${title || (k === 'engine' ? `${base} Engine` : `${base} Code`)}”`
    if (scenes.length)
      return {
        what: `${what} with a world inside (${listNames(scenes, 2)})`,
        split: `publish the whole thing as one playground, ${named(`${base} World`, 'biome')}, with the code (${keep}) inside its own folder there (such as engine/) and listed under the playground’s "includes". Code is never published on its own.`
      }
    if (artPack)
      return {
        what: `${what} with an art pack inside (${plural(artFiles.length, artPack.replace(/s$/, ''))}: ${listNames(artFiles, 2)})`,
        split: `${artPack === 'models' ? `publish the models as ${named(`${base} ${artPack[0].toUpperCase()}${artPack.slice(1)}`, 'art')}, and ` : ''}put the code (${keep})${artPack === 'models' ? '' : ` and the ${artPack}`} inside the playground that uses ${artPack === 'models' ? 'it' : 'them'}, listed under that playground’s "includes". Code is never published on its own.`
      }
    return undefined
  }
  const codeInside = (): Detection['mix'] => {
    const isEngine = !!(marker || nameSays || layout || sig.loop)
    const codeName = `“${isEngine ? nameSays || `${base} Engine` : `${base} Code`}”`
    return {
      what: `an asset with ${isEngine ? 'engine code' : 'code'} inside (${listNames(code, 2)})`,
      split: `publish the models as ${named(title || base, 'art')} without the code, and put the code (${codeName}) inside the playground that uses it, listed under that playground’s "includes". A small viewer can stay in examples/ or demo/.`
    }
  }

  // A biome the folder says it is: its own code (the page that starts it, small scripts) may be inside.
  const world = scenes.length ? `a scene file (${listNames(scenes, 2)})` : by.scene.length ? `a scene file (${listNames(by.scene, 2)})` : ''
  if (stated === 'biome' && (by.scene.length || shown.demo || shown.demoMissing || models.length))
    return biome(`evani.json says it is a playground, and it has ${shown.demo ? `a page that starts it (${shown.demo})` : world || `models (${listNames(models, 2)})`}`)
  // A page at the top that starts a world (a scene or models): a biome that runs in a browser.
  const codeAsset = stated === 'asset' || stated === 'engine' || stated === 'codepack'
  if (shown.demo && (by.scene.length || models.length) && !(codeAsset && code.length))
    return biome(`it has a page that starts it (${shown.demo}) and a world (${listNames(by.scene.length ? by.scene : models, 2)})`)
  // An art asset the folder says it is, with code inside: refused with how to split it.
  if (stated === 'asset' && !scenes.length && code.length && media) {
    const t = assetType()
    return { kind: 'asset', sort: 'art', ...(t.assetType ? { assetType: t.assetType } : {}), because: 'it has art and evani.json says it is an asset', mix: codeInside() }
  }
  if (engineSign) return asset('engine', engineSign, carried('engine'))
  if (settled) return asset(settled, settledWhy, carried(settled))
  if (scenes.length && code.length) {
    if (stated === 'codepack') return asset('codepack', `it has code (${listNames(code, 2)}) and evani.json says it is a Code Pack`, carried('codepack'))
    return biome(`it has ${world} and its own code (${listNames(code, 2)})`)
  }
  if (by.scene.length && !code.length) return biome(`it has ${world}${media ? ` and ${plural(media, 'other art file')}` : ''}`)
  if (code.length) {
    if (choiceWhy) return { kind: null, because: choiceWhy, fix: ENGINE_OR_PACK, choice: { types: ['engine', 'codepack'], why: choiceWhy } }
    const mix = carried('codepack')
    const calls = `it is called when needed: no per-frame loop in its code (${plural(code.length, 'file')})`
    // The entry file it names is a code file people call (never a package manifest: those don't decide the kind).
    const callEntry = [entry, ...by.code].find((p) => p && ENTRY.test(baseName(p)) && !MANIFEST_ENTRY.test(baseName(p)))
    if (callEntry) return asset('codepack', `${calls}, with an entry file (${callEntry})`, mix)
    if (readme) return asset('codepack', `${calls}, with a README`, mix)
    if (entry) return asset('codepack', calls, mix)
    return {
      kind: null,
      because: `it has code (${listNames(code, 2)}) but no README or entry file`,
      fix: 'Code isn’t taken on its own: put it inside the playground that uses it (listed under that playground’s "includes"), and publish the playground'
    }
  }
  if (media || by.font.length) {
    const t = assetType()
    if (t.kind === null) return t as Detection
    return { kind: 'asset', sort: 'art', ...t } as Detection
  }
  if (by.code.length) return asset('codepack', `it has code (${plural(by.code.length, 'file')}) only in examples or demo`)
  if (by.other.length || by.video.length)
    return { kind: null, because: `none of its files are code, scenes, models, pictures, sounds or fonts (${listNames([...by.other, ...by.video])})`, fix: `To fix it, ${HOW_TO_TELL}` }
  return { kind: null, because: files.length ? 'it has only notes and the preview, nothing that makes an item' : 'the folder is empty', fix: `To fix it, ${HOW_TO_TELL}` }

  // Which sort of art (or why it can't tell).
  function assetType(): { kind?: null; assetType?: AssetType; because: string; fix?: string } {
    const pick = (t: AssetType | undefined, what: string) => ({ ...(t ? { assetType: t } : {}), because: `it has only ${what} (${plural(media + by.font.length, 'file')})` })
    if (by.model.length) return pick('model', by.texture.length + by.picture.length ? 'models and their textures' : 'models')
    const pictures = by.texture.length + by.picture.length
    if (by.sound.length && pictures) {
      const st = manifest?.assetType
      if (st === 'sound' || st === 'texture' || st === 'image') return { assetType: st, because: `it has sounds and pictures, and evani.json says it is ${st === 'image' ? 'pictures' : `${st}s`}` }
      return {
        kind: null,
        because: `it has both sounds (${listNames(by.sound, 2)}) and pictures (${listNames([...by.texture, ...by.picture], 2)})`,
        fix: 'Upload the sounds and the pictures as two separate assets, or add "assetType": "sound" (or "texture" or "image") to evani.json'
      }
    }
    if (by.sound.length) return pick('sound', 'sounds')
    if (!pictures) return pick(undefined, 'fonts')
    const tex = by.texture.length > 0 || by.picture.some((p) => TEXTURE_HINT.test(p))
    return tex ? pick('texture', 'textures') : pick('image', 'pictures')
  }
}

// ---- The manifest ----

const clean = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim().slice(0, max) : '')
const oneLine = (v: unknown, max: number): string => clean(v, max * 2).replace(/\s+/g, ' ').slice(0, max)

export function cleanTags(v: unknown): string[] {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;\n]/) : []
  const out: string[] = []
  for (const t of raw) {
    if (typeof t !== 'string') continue
    const tag = t.trim().toLowerCase().replace(/^#/, '').replace(/[^a-z0-9 -]/g, '').replace(/\s+/g, ' ').trim().slice(0, LIMITS.tagMax)
    if (tag && !out.includes(tag)) out.push(tag)
  }
  return out.slice(0, 20)
}

// The "uses" list: the parts an item is built from, each a name or library
// link with an optional role line ("Ocean Engine — the water"). Parts are
// references, not separate downloads and not a second kind. Accepts plain
// strings, "Ref — role" strings (a spaced em or en dash), and objects
// {"ref": "...", "role": "the water"} ("name" works for "ref").
export interface UseEntry {
  ref: string
  role?: string
}
export function readUses(v: unknown): { uses: UseEntry[]; problems: string[] } {
  const raw: unknown[] = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[;\n]|,(?![^(]*\))/) : v && typeof v === 'object' ? [v] : []
  const uses: UseEntry[] = []
  const problems: string[] = []
  const seen = new Set<string>()
  for (const c of raw) {
    let ref = ''
    let role = ''
    if (typeof c === 'string') {
      const m = /^(.*?\S)\s+[—–]\s+(.+)$/.exec(c.trim())
      ;[ref, role] = m ? [m[1], m[2]] : [c, '']
    } else if (c && typeof c === 'object') {
      const o = c as Record<string, unknown>
      ref = typeof o.ref === 'string' ? o.ref : typeof o.name === 'string' ? o.name : typeof o.item === 'string' ? o.item : ''
      role = typeof o.role === 'string' ? o.role : ''
      if (!ref.trim()) {
        problems.push(`a part${role ? ` (“${oneLine(role, 40)}”)` : ''} doesn’t say which item it is`)
        continue
      }
    } else continue
    ref = oneLine(ref, 200)
    role = oneLine(role, 200)
    if (!ref) continue
    if (role.length > LIMITS.useRoleMax) problems.push(`the role for “${ref.slice(0, 40)}” has ${role.length} characters (at most ${LIMITS.useRoleMax})`)
    const key = ref.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    uses.push(role ? { ref, role: role.slice(0, LIMITS.useRoleMax) } : { ref })
  }
  return { uses: uses.slice(0, LIMITS.usesMax), problems }
}
export const cleanUses = (v: unknown): UseEntry[] => readUses(v).uses
// "Ocean Engine — the water", as people read one entry.
export const useLine = (u: UseEntry): string => (u.role ? `${u.ref} — ${u.role}` : u.ref)

// The "includes" list: what a biome carries inside its own folder (its engines,
// HUD, Code Packs, models), each with a name, a type, the folder or file inside
// the biome where it lives, and a short role. Accepts objects {"name", "type",
// "path", "role"} ("ref": "./engine/" works for the path, "title" for the name)
// and template strings "Ocean Engine (engine) — the water, in engine/".
export interface IncludeEntry {
  name: string
  type: IncludeType
  path?: string
  role?: string
}
const cleanIncludePath = (v: string): string => v.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
function includeFromText(t: string): Partial<IncludeEntry> & { name: string; typeWord?: string } {
  let rest = t.trim()
  let path = ''
  const inAt = /,?\s+in\s+([^\s,;]+)\s*$/i.exec(rest)
  if (inAt && /[/.]/.test(inAt[1])) {
    path = inAt[1]
    rest = rest.slice(0, inAt.index).trim()
  }
  let role = ''
  const dash = /^(.*?\S)\s+[—–-]\s+(.+)$/.exec(rest)
  if (dash) [rest, role] = [dash[1], dash[2]]
  let typeWord: string | undefined
  const paren = /^(.*?\S)\s*\(([^()]*)\)\s*$/.exec(rest)
  if (paren) [rest, typeWord] = [paren[1], paren[2]]
  return { name: rest, ...(typeWord ? { typeWord } : {}), ...(path ? { path } : {}), ...(role ? { role } : {}) }
}
export function readIncludes(v: unknown): { includes: IncludeEntry[]; problems: string[] } {
  const raw: unknown[] = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[;\n]/) : v && typeof v === 'object' ? [v] : []
  const includes: IncludeEntry[] = []
  const problems: string[] = []
  const seen = new Set<string>()
  for (const c of raw) {
    let name = ''
    let typeWord: unknown
    let path = ''
    let role = ''
    if (typeof c === 'string') {
      if (!c.trim()) continue
      const e = includeFromText(c)
      ;({ name } = e)
      typeWord = e.typeWord
      path = e.path ?? ''
      role = e.role ?? ''
    } else if (c && typeof c === 'object') {
      const o = c as Record<string, unknown>
      const ref = typeof o.ref === 'string' ? o.ref : ''
      name = typeof o.name === 'string' ? o.name : typeof o.title === 'string' ? o.title : ''
      typeWord = o.type ?? o.kind ?? o.assetType
      path = typeof o.path === 'string' ? o.path : typeof o.folder === 'string' ? o.folder : ref
      role = typeof o.role === 'string' ? o.role : ''
    } else continue
    name = oneLine(name, 200)
    role = oneLine(role, 200)
    path = cleanIncludePath(oneLine(path, 300))
    if (!name) {
      problems.push(`a part${path ? ` (${path})` : ''} has no name`)
      continue
    }
    if (name.length > LIMITS.includeNameMax) problems.push(`the name “${name.slice(0, 40)}…” has ${name.length} characters (at most ${LIMITS.includeNameMax})`)
    if (role.length > LIMITS.useRoleMax) problems.push(`the role for “${name.slice(0, 40)}” has ${role.length} characters (at most ${LIMITS.useRoleMax})`)
    if (path && !safeBundlePath(path.replace(/\/+$/, ''))) problems.push(`the path for “${name.slice(0, 40)}” (${path.slice(0, 60)}) isn’t a plain folder or file inside the playground`)
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const e: IncludeEntry = { name: name.slice(0, LIMITS.includeNameMax), type: parseIncludeType(typeWord) }
    if (path) e.path = path
    if (role) e.role = role.slice(0, LIMITS.useRoleMax)
    includes.push(e)
  }
  if (includes.length > LIMITS.includesMax) problems.push(`it lists ${includes.length} parts (at most ${LIMITS.includesMax})`)
  return { includes: includes.slice(0, LIMITS.includesMax), problems }
}
export const cleanIncludes = (v: unknown): IncludeEntry[] => readIncludes(v).includes
// "Ocean Engine (Engine) — the water", as people read one entry.
export const includeLine = (e: IncludeEntry): string => `${e.name} (${INCLUDE_TYPE_NAMES[e.type]?.title ?? 'Part'})${e.role ? ` — ${e.role}` : ''}`

export function cleanCredits(v: unknown): string[] {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[;\n]|,(?![^(]*\))/) : []
  return [...new Set(raw.filter((c): c is string => typeof c === 'string').map((c) => oneLine(c, 120)).filter(Boolean))].slice(0, LIMITS.creditsMax)
}

// A manifest from loose fields (evani.json, the template, a tool call). Unknown fields are dropped.
export function normalizeManifest(x: any): UploadManifest {
  const m: UploadManifest = {
    title: oneLine(x?.title ?? x?.name, 200),
    tagline: clean(x?.tagline, 400),
    description: clean(x?.description, LIMITS.descriptionMax + 1000),
    licence: oneLine(x?.licence ?? x?.license, 60),
    tags: cleanTags(x?.tags),
    credits: cleanCredits(x?.credits)
  }
  // "biome", "asset", and the old kinds "engine" and "package" ("Code Pack"), which are assets of that sort.
  const k = readKind(x?.kind, x?.assetType ?? x?.asset_type)
  if (k) m.kind = k.kind
  // A Scene: "kind": "scene", or "form": "scene" (alone, or next to "kind": "playground"). An asset has no form.
  const form = k?.form ?? parsePlaygroundForm(x?.form)
  if (form && (!m.kind || m.kind === 'biome')) {
    m.form = form
    if (form === 'scene') m.kind = 'biome'
  }
  const assetType = k?.assetType ?? (k?.kind === 'biome' ? undefined : parseAssetType(x?.assetType ?? x?.asset_type))
  if (assetType && m.kind !== 'biome') m.assetType = assetType
  const version = oneLine(x?.version, 40)
  if (version) m.version = version
  if (x?.rightsConfirmed === true) m.rightsConfirmed = true
  const runs = oneLine(x?.runs, 20).toLowerCase()
  if (runs === 'browser' || runs === 'web') m.runs = 'browser'
  else if (runs === 'install' || runs === 'installed') m.runs = 'install'
  const demo = oneLine(x?.demo, 300)
  if (demo) m.demo = demo
  const video = oneLine(x?.video, 300)
  if (video) m.video = video
  const uses = cleanUses(x?.uses)
  if (uses.length) m.uses = uses
  const includes = cleanIncludes(x?.includes ?? x?.included)
  if (includes.length) m.includes = includes
  const branch = cleanBranch(x)
  if (branch) m.branch = branch
  const origin = readOrigin(x)
  if (origin) m.origin = origin
  const roam = x?.freeRoam ?? x?.free_roam
  if (typeof roam === 'boolean') m.freeRoam = roam
  return m
}

// "branch": {"of": "<link, id, @handle/slug or name>", "kind": "style" | "variant"} (or branchOf / branchKind).
export function cleanBranch(x: any): UploadManifest['branch'] | undefined {
  const b = x?.branch
  const of = oneLine(typeof b === 'string' ? b : (b?.of ?? b?.parent ?? x?.branchOf ?? x?.branch_of), 300)
  const kind = oneLine(typeof b === 'object' && b ? (b.kind ?? x?.branchKind ?? x?.branch_kind) : (x?.branchKind ?? x?.branch_kind), 20).toLowerCase()
  return of || kind ? { of, kind } : undefined
}

// The folder's evani.json (null when there is none; 'bad' when it isn't valid JSON).
export function readManifest(files: UploadFile[]): Record<string, unknown> | null | 'bad' {
  const f = files.find((x) => x.path.replace(/\\/g, '/').toLowerCase() === MANIFEST_FILE)
  if (!f) return null
  try {
    const j = JSON.parse(textOf(f.data))
    return j && typeof j === 'object' && !Array.isArray(j) ? j : 'bad'
  } catch {
    return 'bad'
  }
}

// evani.json as Evani.App writes it into the bundle.
export function manifestBytes(m: UploadManifest): Uint8Array {
  const out: Record<string, unknown> = { title: m.title, tagline: m.tagline, kind: m.kind }
  if (m.assetType) out.assetType = m.assetType
  if (m.version) out.version = m.version
  Object.assign(out, { licence: m.licence, tags: m.tags, credits: m.credits, description: m.description })
  if (m.rightsConfirmed) out.rightsConfirmed = true
  if (m.runs) out.runs = m.runs
  if (m.demo) out.demo = m.demo
  if (m.video) out.video = m.video
  if (m.uses?.length) out.uses = m.uses.map((u) => (u.role ? { ref: u.ref, role: u.role } : u.ref))
  if (m.includes?.length) out.includes = m.includes.map((e) => ({ name: e.name, type: e.type, ...(e.path ? { path: e.path } : {}), ...(e.role ? { role: e.role } : {}) }))
  if (m.branch?.of) out.branch = { of: m.branch.of, kind: m.branch.kind }
  if (m.freeRoam === true) out.freeRoam = true
  if (m.kind === 'biome' && m.form === 'scene') out.form = 'scene'
  if (m.origin && m.origin.type !== 'unknown') out.origin = m.origin.type === 'own' ? { type: 'own' } : { type: m.origin.type, source: m.origin.source, author: m.origin.author }
  return new TextEncoder().encode(`${JSON.stringify(out, null, 2)}\n`)
}

// ---- Licence files ----

// Which licence a LICENSE file's text is, as far as plain keywords tell.
export function licenceOfText(t: string): string | null {
  if (/permission is hereby granted, free of charge/i.test(t)) return 'MIT'
  if (/apache license[\s,]*version 2\.0/i.test(t) || /licensed under the apache license/i.test(t)) return 'Apache-2.0'
  if (/attribution-sharealike 4\.0|CC[ -]BY-SA 4\.0/i.test(t)) return 'CC-BY-SA-4.0'
  if (/attribution 4\.0 international|CC[ -]BY 4\.0/i.test(t)) return 'CC-BY-4.0'
  if (/\bCC0\b|creative commons zero|public domain dedication/i.test(t)) return 'CC0-1.0'
  if (/evani use only|evani-use-only/i.test(t)) return 'EVANI-USE-ONLY'
  if (/gnu (affero |lesser )?general public license/i.test(t)) return 'a GPL licence'
  if (/redistribution and use in source and binary forms/i.test(t)) return 'a BSD licence'
  if (/mozilla public license/i.test(t)) return 'the Mozilla licence'
  if (/free and unencumbered software released into the public domain/i.test(t)) return 'the Unlicense'
  if (/attribution-noncommercial|CC[ -]BY-NC/i.test(t)) return 'a non-commercial Creative Commons licence'
  if (/all rights reserved/i.test(t) && t.length < 600) return '“all rights reserved”'
  return null
}

// ---- Placeholders ----

const PLACEHOLDER_TITLE =
  /^(untitled|new folder|new item|test|testing|asdf+|qwerty|foo|bar|baz|temp|tmp|placeholder|sample|example|my (item|package|biome|asset|project|thing)|item|package|biome|asset|name|title|todo|tbd|x+|a+)( ?\(?\d*\)?)?$/i
const PLACEHOLDER_TEXT = /lorem ipsum|dolor sit amet|<\s*(your|a|an|one|two|optional|folder|name|the)\b[^<>\n]{0,80}>|description goes here|(tagline|description|text) here\b|add a description/i
const placeholderText = (t: string) => PLACEHOLDER_TEXT.test(t) || /^(todo|tbd|tba|n\/a|none|-+|\.+|x+)$/i.test(t.trim())

// ---- The check ----

export interface CheckInput {
  files: UploadFile[]
  manifest: Partial<UploadManifest> // the details (title, licence, ...); evani.json fills gaps
  claimedKind?: ItemKind // what the item already is, or what the uploader said
  claimedType?: AssetType // and its sort of asset (an engine, a Code Pack...)
  claimedForm?: PlaygroundForm // a playground: the form it already has (a new version that says nothing keeps it)
  facts?: UploadFacts
}

const fill = (s: string, path?: string, detail?: string) => s.replace(/\{path\}/g, path ?? '').replace(/\{detail\}/g, detail ?? '')

export const ruleLevel = (code: string, sort: Sort | null): Level | null => {
  const r = RULES[code]
  if (!r) return null
  if (typeof r.level === 'string') return r.level
  return sort ? (r.level[sort] ?? null) : null
}

// The tags and attributes a demo page loads files through.
const PAGE_REF = /<(?:script|img|audio|video|source|iframe|track|embed)\b[^>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)')|<link\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi

const kb = (n: number) => (n < MB ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / MB).toFixed(1)} MB`)
const px = (w: number, h: number) => `${w} × ${h} pixels`
const mins = (s: number) => (s < 60 ? `${Math.round(s)} seconds` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`)

export function checkUpload(input: CheckInput): UploadReport {
  const problems: Problem[] = []
  const seenOnce = new Set<string>()
  let kind: ItemKind | null = null
  let sort: Sort | null = null
  const add = (code: string, o: { path?: string; detail?: string; fixDetail?: string; once?: boolean; key?: string } = {}) => {
    const level = ruleLevel(code, sort)
    if (!level) return
    const key = `${code}\u0000${o.once ? '' : (o.key ?? o.path ?? '')}`
    if (seenOnce.has(key)) return
    seenOnce.add(key)
    const r = RULES[code]
    problems.push({ code, level, message: fill(r.message, o.path, o.detail), fix: fill(r.fix, o.path, o.fixDetail ?? o.detail), ...(o.path ? { path: o.path } : {}) })
  }

  // Paths first: what the rest may trust.
  const files: UploadFile[] = []
  const lowerSeen = new Set<string>()
  for (const f of input.files) {
    const safe = safeBundlePath(f.path)
    if (!safe) {
      add('unsafe-path', { path: String(f.path).slice(0, 200) })
      continue
    }
    const low = safe.toLowerCase()
    if (lowerSeen.has(low)) add('path-clash', { path: safe })
    lowerSeen.add(low)
    files.push({ path: safe, data: f.data })
  }
  for (const l of input.facts?.links ?? []) add('link', { path: l })
  // An Evani.commons package goes only through the Evani.commons tab's Share and the server check (COMMONS_UPLOAD_RULE).
  if (files.some((f) => f.path === 'commons.json') && files.some((f) => f.path === 'patch.diff' || f.path === 'params.json')) add('commons-package', { path: 'commons.json', once: true })

  // The details: evani.json, then what the uploader said on top.
  const raw = readManifest(files)
  if (raw === 'bad') add('manifest-bad', { path: MANIFEST_FILE })
  const fromFile = raw && raw !== 'bad' ? normalizeManifest(raw) : null
  const given = normalizeManifest(input.manifest)
  const m: UploadManifest = {
    title: given.title || fromFile?.title || '',
    tagline: given.tagline || fromFile?.tagline || '',
    description: given.description || fromFile?.description || '',
    licence: given.licence || fromFile?.licence || '',
    tags: given.tags.length ? given.tags : (fromFile?.tags ?? []),
    credits: given.credits.length ? given.credits : (fromFile?.credits ?? [])
  }
  const statedKind = given.kind ?? fromFile?.kind
  const statedType = given.assetType ?? fromFile?.assetType
  const version = given.version ?? fromFile?.version
  if (version) m.version = version
  if (given.rightsConfirmed || fromFile?.rightsConfirmed) m.rightsConfirmed = true
  const runsSaid = given.runs ?? fromFile?.runs
  const demoSaid = given.demo ?? fromFile?.demo
  const videoSaid = given.video ?? fromFile?.video
  const uses = given.uses?.length ? given.uses : fromFile?.uses
  if (uses?.length) m.uses = uses
  for (const v of [raw && raw !== 'bad' ? raw.uses : undefined, (input.manifest as { uses?: unknown })?.uses]) {
    const bad = readUses(v).problems
    if (bad.length) add('uses-bad', { detail: bad.slice(0, 3).join('; '), once: true })
  }
  const includes = given.includes?.length ? given.includes : fromFile?.includes
  if (includes?.length) m.includes = includes
  for (const v of [raw && raw !== 'bad' ? (raw.includes ?? raw.included) : undefined, (input.manifest as { includes?: unknown })?.includes]) {
    const bad = readIncludes(v).problems
    if (bad.length) add('includes-bad', { detail: bad.slice(0, 3).join('; '), once: true })
  }
  const branch = given.branch?.of ? given.branch : fromFile?.branch
  if (branch) {
    m.branch = branch
    if (!branch.of) add('branch-bad', { detail: 'it doesn’t say which item it’s a branch of.', once: true })
    else if (!parseBranchKind(branch.kind)) add('branch-bad', { detail: `say whether it’s a style or a variant of ${branch.of}${branch.kind ? ` (not “${branch.kind}”)` : ''}.`, once: true })
    else m.branch = { of: branch.of, kind: parseBranchKind(branch.kind)! }
  }
  // Whose work: the answer given, then evani.json, then what the item already says (older items: their own work).
  const asInput = (o: Origin): OriginInput => ({ type: o.type, source: o.source ?? '', author: o.author ?? '' })
  const originIn = given.origin ?? fromFile?.origin ?? (input.facts?.originDefault ? asInput(input.facts.originDefault) : undefined)
  const originCheck = checkOrigin(originIn)
  if (originCheck.ok) m.origin = asInput(originCheck.ok)
  else if (originIn) m.origin = originIn
  for (const pr of originCheck.problems) add(pr.code, { detail: pr.detail, once: true })

  // What is it?
  // Exactly one kind: a list, several kinds or an unknown word in evani.json or the details is refused.
  for (const v of [raw && raw !== 'bad' ? raw.kind : undefined, (input.manifest as { kind?: unknown })?.kind]) {
    if (isHudWord(v) || (typeof v === 'string' && v.split(/\s*(?:[,;/&+|]|\band\b|\bor\b)\s*/i).some(isHudWord))) {
      add('kind-closed', { detail: 'A HUD is part of the playground that shows it.', once: true })
      continue
    }
    const one = readOneKind(v)
    if ('problem' in one) add('kind-bad', { detail: one.problem, once: true })
  }
  const detected = detectKind(files, {
    kind: statedKind ?? input.claimedKind,
    assetType: statedType ?? (statedKind ? undefined : input.claimedType),
    title: m.title,
    ...(runsSaid ? { runs: runsSaid } : {}),
    ...(demoSaid ? { demo: demoSaid } : {}),
    ...(videoSaid ? { video: videoSaid } : {})
  })
  kind = detected.kind
  sort = detected.sort ?? (kind ? sortOf(kind, detected.assetType) : null)
  if (kind) m.kind = kind
  if (detected.assetType && kind === 'asset') m.assetType = detected.assetType
  if (kind === 'biome') {
    // No world size: an old "size" in evani.json or the details is ignored. Only the total size of the files is limited (below).
    // Free roam: every playground must support it, said in evani.json / the details, or in evani.toml for Evani.Dev games.
    const toml = files.find((f) => f.path.toLowerCase() === EVANI_TOML_FILE)
    const tomlText = toml ? textOf(toml.data.subarray(0, 256 * 1024)) : ''
    // Its form: what the upload says (the details, evani.json, evani.toml), else what the item already is. A game example by default.
    const form = given.form ?? fromFile?.form ?? (toml ? formFromToml(tomlText) : undefined) ?? input.claimedForm
    if (form === 'scene') m.form = 'scene'
    const roam = given.freeRoam ?? fromFile?.freeRoam ?? (toml ? freeRoamFromToml(tomlText) : undefined)
    if (roam === true) m.freeRoam = true
    else add(m.form === 'scene' ? 'scene-free-roam-missing' : 'free-roam-missing', { once: true })
  }
  // How a biome is shown working.
  if (kind === 'biome') {
    if (detected.runs) m.runs = detected.runs
    if (detected.demo) m.demo = detected.demo
    if (detected.video) m.video = detected.video
  }
  // The one rule: biomes and models only. An engine, a Code Pack, or textures, sounds, pictures or fonts on their own are refused.
  const closed = !kind && detected.choice ? `It looks like an engine or a Code Pack (${detected.choice.why.replace(/\. It could be [^.]*$/, '').replace(/\.$/, '')}).` : kind === 'asset' && !(detected.assetType && PUBLISHABLE_ASSET_TYPES.includes(detected.assetType)) ? `It looks like ${sortWithA(sort ?? 'art').replace(/^an asset$/, 'an asset with no models')}${detected.assetType && sort === 'art' ? ` (${ASSET_TYPE_NAMES[detected.assetType].words})` : ''}, because ${detected.because}.` : ''
  if (closed) add('kind-closed', { detail: closed, once: true })
  if (!kind && detected.choice && !closed)
    add('kind-choice', { detail: `${detected.choice.types.map((t) => kindWordOf('asset', t)).join(' or ')}: ${detected.choice.why.replace(/\. It could be [^.]*$/, '')}`, once: true })
  else if (!kind && !closed) add('kind-unknown', { detail: `${detected.because}. ${detected.fix ?? ''}`.trim(), once: true })
  if (kind && detected.mix) add('mixed-kinds', { detail: detected.mix.what, fixDetail: detected.mix.split, once: true })
  // What it was published as, or what evani.json says: an untyped "asset" fits any sort of asset.
  const claims: [ItemKind | undefined, AssetType | undefined, string][] = [
    [input.claimedKind, input.claimedType, 'It was published as'],
    [statedKind, statedType, 'evani.json says it is']
  ]
  if (kind && sort) {
    for (const [c, t, said] of claims) {
      if (!c || !ITEM_KINDS.includes(c)) continue
      const typed = c === 'asset' && t ? sortOf(c, t) : null
      if (c !== kind || (typed && typed !== sort)) {
        add('kind-mismatch', { detail: `${said} ${kindWordOf(c, t)}, but it looks like ${sortWithA(sort)}, because ${detected.because}`, once: true })
        break
      }
    }
  }

  // About it.
  const title = m.title
  if (title.length < LIMITS.titleMin || title.length > LIMITS.titleMax) add('title-length', { detail: title ? `it has ${title.length}` : 'it has none' })
  else if (title.length > LIMITS.titleWarn) add('title-long', { detail: String(title.length) })
  if (title && PLACEHOLDER_TITLE.test(title)) add('placeholder', { key: 'title', detail: `name ("${title}")` })
  if (!m.tagline) add('tagline-missing')
  else if (m.tagline.includes('\n') || m.tagline.length > LIMITS.taglineMax) add('tagline-bad', { detail: m.tagline.includes('\n') ? 'it has several lines' : `it has ${m.tagline.length} characters` })
  else if (m.tagline.length < LIMITS.taglineWarn) add('tagline-short', { detail: String(m.tagline.length) })
  if (m.tagline && placeholderText(m.tagline)) add('placeholder', { key: 'tagline', detail: 'tagline' })
  if (m.description.length < LIMITS.descriptionMin) add('description-short', { detail: String(m.description.length) })
  else if (m.description.length > LIMITS.descriptionMax) add('description-long', { detail: String(m.description.length) })
  if (m.description && placeholderText(m.description)) add('placeholder', { key: 'description', detail: 'description' })
  if (m.tags.length < LIMITS.tagsMin || m.tags.length > LIMITS.tagsMax) add('tags-count', { detail: `it has ${m.tags.length}` })
  const licence = licenceById(m.licence)
  if (!licence) add('licence-unknown', { detail: m.licence ? `"${m.licence}" isn’t one of the library’s licences` : 'none given' })
  else if (!licence.open) add('licence-closed', { detail: licence.name.replace(/ \(retired\)$/, '') })
  if (originCheck.ok?.type === 'third-party-mit' && licence && licence.id !== 'MIT') add('origin-licence', { detail: `you chose ${licence.name}`, once: true })
  if (sort === 'art' && !m.rightsConfirmed) add('rights-unconfirmed')

  // Every file.
  const byLower = new Map(files.map((f) => [f.path.toLowerCase(), f]))
  let bytes = 0
  let contentBytes = 0
  let contentFiles = 0
  let tinyFiles = 0
  for (const f of files) {
    const p = f.path
    const name = baseName(p)
    const ext = extOf(p)
    const b = f.data
    bytes += b.length
    const role = roleOf(p)
    if (role !== 'meta' && role !== 'note') {
      contentFiles++
      contentBytes += b.length
      if (b.length <= 16) tinyFiles++
    }
    if (SECRET_NAME.test(name)) add('secret-file', { path: p })
    if (EXECUTABLE.has(ext) || isExecutableBytes(b)) add('executable', { path: p })
    if (ARCHIVE.has(ext) || (!ZIP_BASED.has(ext) && ext !== 'svgz' && archiveBytes(b))) add('archive', { path: p })
    const promise = CONTENT[ext]
    if (promise && !promise[1](b)) add('type-mismatch', { path: p, detail: promise[0] })
    if (b.length <= LIMITS.secretScanBytes && looksText(p, b)) {
      const t = textOf(b)
      for (const [re, what] of SECRET_TEXT) {
        const hit = re.exec(t)
        if (hit && !/EXAMPLE|XXXX|your[_-]?key/i.test(hit[0])) {
          add('secret-text', { path: p, detail: what })
          break
        }
      }
      if (ext === 'svg' && /<script[\s>]|\son[a-z]+\s*=|javascript:/i.test(t)) add('svg-script', { path: p })
      if (README_NAME.test(name) && !p.includes('/') && placeholderText(t)) add('placeholder', { path: p, detail: 'README' })
    }
    // Pictures (not the preview, which has its own rules).
    if ((PICTURE.has(ext) || ext === 'ktx2') && !PREVIEW_NAMES.includes(p.toLowerCase())) {
      const size = imageSize(b)
      if (size) {
        const side = Math.max(size.width, size.height)
        if (side > LIMITS.textureMaxPx) add('texture-huge', { path: p, detail: px(size.width, size.height) })
        else if (side > LIMITS.textureWarnPx) add('texture-big', { path: p, detail: px(size.width, size.height) })
      }
    }
    // Models and scene files.
    if (ext === 'gltf' || ext === 'glb') {
      const j = gltfJson(b, ext)
      if (j) {
        const tris = gltfTriangles(j)
        if (tris > LIMITS.trianglesMax) add('triangles-huge', { path: p, detail: tris.toLocaleString('en-GB') })
        else if (tris > LIMITS.trianglesWarn) add('triangles-many', { path: p, detail: tris.toLocaleString('en-GB') })
        for (const list of [j.buffers, j.images]) {
          for (const r of Array.isArray(list) ? list : []) if (typeof r?.uri === 'string') checkRef(p, r.uri)
        }
      }
    } else if (roleOf(p) === 'scene' && ext === 'json') {
      try {
        walkRefs(JSON.parse(textOf(b)), (ref) => checkRef(p, ref))
      } catch {
        add('type-mismatch', { path: p, detail: 'JSON' })
      }
    }
    // Sounds.
    if (SOUND.has(ext)) {
      if (b.length > LIMITS.soundMaxBytes) add('sound-big', { path: p, detail: kb(b.length) })
      const secs = ext === 'wav' ? wavSeconds(b) : null
      if (secs !== null) {
        if (secs > LIMITS.soundMaxSeconds) add('sound-too-long', { path: p, detail: mins(secs) })
        else if (secs > LIMITS.soundWarnSeconds) add('sound-long', { path: p, detail: mins(secs) })
      }
    }
  }

  function checkRef(from: string, uri: string): void {
    if (uri.startsWith('data:')) return
    if (/^[a-z][a-z0-9+.-]*:/i.test(uri) || uri.startsWith('//')) {
      add('external-reference', { path: from, detail: uri.slice(0, 120) })
      return
    }
    let ref = uri.split(/[?#]/)[0]
    try {
      ref = decodeURIComponent(ref)
    } catch {
      /* keep it as written */
    }
    // Relative to the file that points, or else to the top of the folder.
    const candidates = ref.startsWith('/') ? [resolveRef('', ref.slice(1))] : [resolveRef(dirOf(from), ref), resolveRef('', ref)]
    if (!candidates.some((c) => c !== null && byLower.has(c.toLowerCase()))) add('broken-reference', { path: from, detail: ref.slice(0, 120), key: `${from}\u0000${ref}` })
  }

  // Size and count.
  if (files.length > LIMITS.maxFiles) add('too-many-files', { detail: files.length.toLocaleString('en-GB') })
  const most = sort ? SORT_SPECS[sort].maxBytes : LIMITS.maxBytes
  if (sort === 'biome' && bytes > PLAYGROUND_MAX_TOTAL_BYTES) add('playground-too-big', { detail: bytes - PLAYGROUND_MAX_TOTAL_BYTES < MB / 20 ? `${bytes.toLocaleString('en-GB')} bytes` : kb(bytes) })
  else if (bytes > most) add('too-big', { detail: `${kb(bytes)}; the most ${sort ? `for ${sortWithA(sort)}` : 'the library takes'} is ${kb(most)}` })
  else if (sort && bytes > SORT_SPECS[sort].warnBytes) add('big', { detail: `${kb(bytes)}; aim for under ${kb(SORT_SPECS[sort].warnBytes)}` })
  const packed = input.facts?.packedBytes
  if (packed && packed > 0 && bytes > LIMITS.bombMinBytes && bytes / packed > LIMITS.bombRatio) add('bomb', { detail: `${kb(bytes)} from ${kb(packed)}` })
  if (contentFiles > 0 && (contentBytes === 0 || tinyFiles === contentFiles)) add('empty')
  if (input.facts?.duplicateOf) add('duplicate', { detail: input.facts.duplicateOf })

  // The preview.
  const preview = PREVIEW_NAMES.map((n) => byLower.get(n)).find(Boolean)
  if (!preview) add('preview-missing')
  else {
    const size = imageSize(preview.data)
    if (preview.data.length > LIMITS.previewMaxBytes) add('preview-big', { detail: kb(preview.data.length) })
    if (!size) add('preview-unreadable', { path: preview.path })
    else {
      const short = Math.min(size.width, size.height)
      if (short < LIMITS.previewMinSide) add('preview-small', { detail: px(size.width, size.height) })
      else if (short < LIMITS.previewGoodSide) add('preview-low', { detail: px(size.width, size.height) })
      const ratio = size.width / size.height
      if (Math.abs(ratio - 1) > 0.02 && Math.abs(ratio - 16 / 9) > 0.03) add('preview-shape', { detail: px(size.width, size.height) })
    }
  }

  // README and LICENSE.
  if (!files.some((f) => !f.path.includes('/') && README_NAME.test(f.path))) add('readme-missing')
  if (licence) {
    const lf = files.find((f) => !f.path.includes('/') && LICENCE_NAME.test(f.path))
    if (!lf) {
      if (licence.id !== 'EVANI-USE-ONLY') add('licence-file-missing', { detail: licence.name })
    } else {
      const found = licenceOfText(textOf(lf.data.subarray(0, 64 * 1024)))
      if (found && found !== licence.id) add('licence-mismatch', { detail: `${licenceById(found)?.name ?? found}, not ${licence.name}` })
      else if (!found) add('licence-file-unclear', { detail: licence.name })
    }
  }

  // Per kind.
  if (sort === 'codepack' || sort === 'engine') {
    const code = files.filter((f) => roleOf(f.path) === 'code')
    if (!code.length) add('no-code')
    else if (!code.some((f) => ENTRY.test(baseName(f.path)))) add('no-entry')
  }
  if (sort === 'engine') {
    const readme = files.find((f) => !f.path.includes('/') && README_NAME.test(f.path))
    if (readme && !START_HEADING.test(textOf(readme.data.subarray(0, 256 * 1024)))) add('readme-no-start')
    if (!m.version) add('version-missing', { detail: 'it has none' })
    else if (!SEMVER.test(m.version)) add('version-missing', { detail: `"${m.version}" isn’t like 1.0.0` })
    if (!files.some((f) => DEMO_FOLDER.test(f.path))) add('no-examples')
    if (!files.some((f) => DOCS_PATH.test(f.path))) add('no-docs')
  }
  // A biome is shown working: a playable page when it runs in a browser, a video when it needs installing.
  if (sort === 'biome') {
    // A Scene is flown around on its page: it needs a web page that starts it (never only a video, never install-only).
    if (m.form === 'scene' && !detected.demo)
      add('scene-needs-web', {
        detail: detected.runs === 'install' ? (detected.video || detected.screenshots?.length ? 'is shown only by a video or screenshots' : 'needs installing') : detected.demoMissing ? `names ${detected.demoMissing} as its page, which isn’t in the folder` : 'has no web page (index.html) at the top of the folder',
        once: true
      })
    if (!files.some((f) => roleOf(f.path) === 'scene') && !detected.demo) add('no-scene')
    if (detected.runs === 'browser' && !detected.demo)
      add('demo-missing', { detail: detected.demoMissing ? `evani.json names ${detected.demoMissing}, which isn’t in the folder` : 'it has no index.html at the top of the folder', once: true })
    else if (detected.runs === 'install' && !detected.video && !detected.screenshots?.length) add('video-missing', { once: true })
    else if (!detected.runs) add('biome-runs-unclear', { detail: listNames(detected.pages ?? [], 3), fixDetail: detected.pages?.[0] ?? 'index.html', once: true })
    // Everything the demo page loads must be in the folder.
    const page = detected.demo ? byLower.get(detected.demo.toLowerCase()) : undefined
    if (page && page.data.length <= SCAN_FILE_BYTES * 4) {
      const html = textOf(page.data)
      PAGE_REF.lastIndex = 0
      for (let hit = PAGE_REF.exec(html); hit; hit = PAGE_REF.exec(html)) {
        const ref = (hit[1] ?? hit[2] ?? hit[3] ?? hit[4] ?? '').trim()
        if (!ref || /^(#|\?|data:|blob:|about:|javascript:|mailto:)/i.test(ref) || ref.includes('{{') || ref.includes('${')) continue
        checkRef(page.path, ref)
      }
      // The standard Evani loading screen, installed before uploading.
      const hit = checkLoader(page.path, html, (p) => {
        const f = byLower.get(p.toLowerCase())
        return f ? textOf(f.data.subarray(0, 256 * 1024)) : null
      })
      if (hit) add(hit.code, { detail: hit.detail, once: true })
    }
    // Screenshots of an installed biome: pictures the site can show.
    for (const p of detected.screenshots ?? []) {
      const f = byLower.get(p.toLowerCase())
      if (!f) continue
      const size = imageSize(f.data)
      if (!size || size.format === 'gif') add('screenshot-bad', { path: p, detail: 'it isn’t a PNG, JPEG or WebP picture that can be read' })
      else if (f.data.length > LIMITS.previewMaxBytes) add('screenshot-bad', { path: p, detail: kb(f.data.length) })
      else if (Math.min(size.width, size.height) < LIMITS.previewGoodSide) add('screenshot-bad', { path: p, detail: px(size.width, size.height) })
    }
  }
  // Videos: ones the site can play, small and short enough.
  for (const f of files) {
    if (roleOf(f.path) !== 'video') continue
    const ext = extOf(f.path)
    if (!VIDEO_OK.has(ext)) {
      add('video-bad', { path: f.path, detail: `a .${ext} file` })
      continue
    }
    if (f.data.length > LIMITS.videoMaxBytes) add('video-big', { path: f.path, detail: kb(f.data.length) })
    const secs = ext === 'mp4' ? mp4Seconds(f.data) : webmSeconds(f.data)
    if (secs !== null && secs > LIMITS.videoMaxSeconds) add('video-long', { path: f.path, detail: mins(secs) })
  }
  // Engines and Code Packs are listed once a published biome shows them.
  if ((sort === 'engine' || sort === 'codepack') && !(input.facts?.shownIn && input.facts.shownIn > 0))
    add('showcase-missing', { detail: sort === 'engine' ? 'An engine asset' : 'A Code Pack asset', once: true })
  if (kind === 'biome' && !m.uses?.length && !m.includes?.length) {
    const models = files.filter((f) => roleOf(f.path) === 'model').map((f) => f.path)
    if (models.length) add('uses-missing', { detail: `${plural(models.length, 'model')} (${listNames(models)})` })
  }
  // What a biome includes: only a biome lists it, and every path is in the folder.
  if (m.includes?.length) {
    if (kind && kind !== 'biome') add('includes-bad', { detail: `only a playground lists what it includes, and this is ${sortWithA(sort ?? 'art')}`, once: true })
    else {
      const missing = m.includes.filter((e) => {
        if (!e.path) return false
        const low = e.path.replace(/\/+$/, '').toLowerCase()
        return !files.some((f) => {
          const fl = f.path.toLowerCase()
          return fl === low || fl.startsWith(`${low}/`)
        })
      })
      if (missing.length) add('includes-bad', { detail: missing.slice(0, 3).map((e) => `${e.path} (for “${e.name}”) isn’t in the folder`).join('; '), once: true })
    }
  }

  const blocks = problems.filter((p) => p.level === 'block')
  const warns = problems.filter((p) => p.level === 'warn')
  const checklist = (CHECKLISTS[sort ?? 'unknown'] ?? CHECKLISTS.unknown).map((c) => {
    const hit = problems.filter((p) => c.codes.includes(p.code))
    return { id: c.id, label: c.label, state: hit.some((p) => p.level === 'block') ? 'block' : hit.length ? 'warn' : 'pass' } as ChecklistLine
  })
  // Anything not on a line still shows: as part of "safe".
  const covered = new Set((CHECKLISTS[sort ?? 'unknown'] ?? []).flatMap((c) => c.codes))
  const loose = problems.filter((p) => !covered.has(p.code))
  if (loose.length) {
    const safe = checklist.find((c) => c.id === 'safe')
    if (safe && safe.state !== 'block') safe.state = loose.some((p) => p.level === 'block') ? 'block' : 'warn'
  }
  return { detected, kind, sort, blocks, warns, checklist, manifest: m, stats: { files: files.length, bytes } }
}

// Only the details (name, tagline, description, tags, licence): what the server
// checks when an item is made, before any files arrive.
export function checkDetails(manifest: Partial<UploadManifest>): Problem[] {
  const r = checkUpload({ files: [], manifest })
  const about = new Set([...ABOUT.codes, 'licence-unknown', 'licence-closed'])
  return r.blocks.filter((p) => about.has(p.code))
}

// A relative reference resolved inside the bundle, or null when it climbs out.
function resolveRef(dir: string, ref: string): string | null {
  const parts = dir ? dir.split('/') : []
  for (const s of ref.replace(/\\/g, '/').split('/')) {
    if (!s || s === '.') continue
    if (s === '..') {
      if (!parts.length) return null
      parts.pop()
    } else parts.push(s)
  }
  return parts.join('/')
}

// Strings in a scene file that name a file in the folder.
const FILE_REF = /^[^<>|"?*\n]{1,300}\.(gltf|glb|bin|png|jpe?g|webp|ktx2|hdr|exr|wav|mp3|ogg|flac|obj|fbx|json)$/i
function walkRefs(j: unknown, found: (ref: string) => void, depth = 0): void {
  if (depth > 40) return
  if (typeof j === 'string') {
    if (FILE_REF.test(j.trim())) found(j.trim())
  } else if (Array.isArray(j)) for (const x of j) walkRefs(x, found, depth + 1)
  else if (j && typeof j === 'object') for (const x of Object.values(j)) walkRefs(x, found, depth + 1)
}

// The problems as plain lines (for tools, errors and logs).
export function problemLines(ps: Problem[], max = 20): string[] {
  const out = ps.slice(0, max).map((p) => `${p.message} Fix: ${p.fix}`)
  if (ps.length > max) out.push(`(and ${ps.length - max} more)`)
  return out
}

// The kind as people read it: "biome", "engine asset", "Code Pack asset", "asset (models)".
export const kindLabel = (k: ItemKind | null, assetType?: AssetType, form?: PlaygroundForm): string => {
  if (!k) return 'not sure'
  if (k === 'biome' && form === 'scene') return SCENE_NAMES.word
  if (k === 'asset' && (assetType === 'engine' || assetType === 'codepack')) return `${ASSET_TYPE_NAMES[assetType].word} asset`
  if (k === 'asset' && assetType) return `asset (${ASSET_TYPE_NAMES[assetType].words})`
  return KIND_NAMES[k]?.word ?? k
}
