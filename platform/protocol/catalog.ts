// The plain lists the app, the server and the window all share: item kinds
// and the licences a creator can choose. No Node imports, so the window's
// bundle can use it too (harnessProtocol.ts re-exports it for the rest).

// Two kinds only: a Biome (shown as a Playground: a small interactive example of what can be created with the Evani.dev engine and the Evani.app library) and an Asset (one
// reusable piece). What sort of asset it is goes in `assetType`. Only model
// assets can be published now (see ONLY_BIOMES_AND_MODELS below); the other
// sorts stay readable so older items keep loading. Older items stored the kind
// as 'engine' or 'package' (a Code Pack): readKind() reads those as an asset of
// that sort, so nothing stored has to change.
export type ItemKind = 'biome' | 'asset'
export const ITEM_KINDS: readonly ItemKind[] = ['biome', 'asset']
export type Visibility = 'public' | 'private'

// A playground comes in two forms (owner's ruling 2026-11-08, REPO-09: "playgrounds are game
// examples, Scenes are things like the sun, moon and meadow"): a game example (the default, no
// field) or a Scene, a free-fly view of a place that people fly around on its page. A Scene is
// stored as a biome with `form: 'scene'`, never a third kind, so it keeps everything a playground
// has (the demo, includes, the 40 MB cap, Make it yours). "Scene" here is the library's section;
// Evani.commons' `ref_class: 'scene'` (a sky, terrain or water asset) is a different thing.
export type PlaygroundForm = 'game' | 'scene'
export const PLAYGROUND_FORMS: readonly PlaygroundForm[] = ['game', 'scene']

// The sorts of asset. 'engine' and 'codepack' are code, shown inside a biome.
export type AssetType = 'engine' | 'codepack' | 'model' | 'texture' | 'sound' | 'image'
export const ASSET_TYPES: readonly AssetType[] = ['engine', 'codepack', 'model', 'texture', 'sound', 'image']
export const SHOWCASE_TYPES: readonly AssetType[] = ['engine', 'codepack']

export interface KindNames {
  title: string
  titles: string
  word: string
  words: string
  a: string
}
// What people see for each kind: a title ("Biome") and the word in a sentence ("a biome", "an asset").
export const KIND_NAMES: Record<ItemKind, KindNames> = {
  biome: { title: 'Playground', titles: 'Playgrounds', word: 'playground', words: 'playgrounds', a: 'a' },
  asset: { title: 'Asset', titles: 'Assets', word: 'asset', words: 'assets', a: 'an' }
}
// A Scene, the playground form people fly around ("Scene", "a scene").
export const SCENE_NAMES: KindNames = { title: 'Scene', titles: 'Scenes', word: 'scene', words: 'scenes', a: 'a' }
// And for each sort of asset ("Engine", "a Code Pack").
export const ASSET_TYPE_NAMES: Record<AssetType, KindNames> = {
  engine: { title: 'Engine', titles: 'Engines', word: 'engine', words: 'engines', a: 'an' },
  codepack: { title: 'Code Pack', titles: 'Code Packs', word: 'Code Pack', words: 'Code Packs', a: 'a' },
  model: { title: 'Model', titles: 'Models', word: 'model', words: 'models', a: 'a' },
  texture: { title: 'Texture', titles: 'Textures', word: 'texture', words: 'textures', a: 'a' },
  sound: { title: 'Sound', titles: 'Sounds', word: 'sound', words: 'sounds', a: 'a' },
  image: { title: 'Picture', titles: 'Pictures', word: 'picture', words: 'pictures', a: 'a' }
}
// What a playground is, in one line (everything people and agents read says this), and its one size rule:
// a playground has no world size, only a limit on the total size of its files. ONE constant, so it is easy to change later.
export const PLAYGROUND_DEFINITION = 'a small interactive example of what can be created with the Evani.dev engine and the Evani.app library'
export const SCENE_DEFINITION = 'a free-fly view of a place, such as the sun, the moon or a meadow, that people fly around on its page with no goals or timer'
export const PLAYGROUND_MAX_TOTAL_BYTES = 40 * 1024 * 1024
export const PLAYGROUND_MAX_TOTAL_MB = PLAYGROUND_MAX_TOTAL_BYTES / 1024 / 1024
// The rule in a sentence (the prompt note, the tool notes and the guide say this). Assets have their own limits.
export const PLAYGROUND_SIZE_RULE = `A playground can be up to ${PLAYGROUND_MAX_TOTAL_MB} MB in total (the sum of all its files, uncompressed). It has no world size to pick. Assets have their own limits.`
// "a biome", "an asset"
export const kindWithA = (k: ItemKind): string => `${KIND_NAMES[k].a} ${KIND_NAMES[k].word}`
// "biome or asset"
export const KIND_CHOICES = 'playground or asset'

const squash = (v: string): string => v.trim().toLowerCase().replace(/[^a-z]/g, '')

// A sort of asset from what someone wrote: "engine", "Code Pack", "package", "models", "pictures".
export function parseAssetType(v: unknown): AssetType | undefined {
  if (typeof v !== 'string') return undefined
  const t = squash(v)
  if (t === 'engine' || t === 'engines') return 'engine'
  if (['package', 'packages', 'codepack', 'codepacks', 'pack', 'packs'].includes(t)) return 'codepack'
  if (t === 'model' || t === 'models') return 'model'
  if (t === 'texture' || t === 'textures' || t === 'material' || t === 'materials') return 'texture'
  if (t === 'sound' || t === 'sounds' || t === 'audio' || t === 'music') return 'sound'
  if (t === 'image' || t === 'images' || t === 'picture' || t === 'pictures') return 'image'
  return undefined
}

// A playground's form from what someone wrote: "scene" / "scenes", or "game" (also "playground", the default).
export function parsePlaygroundForm(v: unknown): PlaygroundForm | undefined {
  if (typeof v !== 'string') return undefined
  const t = squash(v)
  if (t === 'scene' || t === 'scenes') return 'scene'
  if (t === 'game' || t === 'games' || t === 'playground' || t === 'playgrounds' || t === 'gameexample' || t === 'gameexamples') return 'game'
  return undefined
}
// An item's form: 'scene' only for a biome stored with form 'scene'; every other playground is a game example.
export const formOf = (it: { kind?: unknown; form?: unknown }): PlaygroundForm | undefined =>
  readKind(it.kind)?.kind === 'biome' ? (it.form === 'scene' ? 'scene' : 'game') : undefined

// A kind (and the sort of asset) from what someone, an older client or an older
// stored item wrote: "biome", "asset", and the old kinds "engine" and
// "package" ("Code Pack", "codepack"), which are assets of that sort now.
// "scene" ("scenes") is a playground in its Scene form: { kind: 'biome', form: 'scene' }.
export function readKind(v: unknown, assetType?: unknown): { kind: ItemKind; assetType?: AssetType; form?: PlaygroundForm } | undefined {
  if (typeof v !== 'string') return undefined
  const t = squash(v)
  if (!t) return undefined
  const given = parseAssetType(assetType)
  if (t === 'biome' || t === 'biomes' || t === 'playground' || t === 'playgrounds') return { kind: 'biome' } // 'biome' is the stored value; people say playground
  if (t === 'scene' || t === 'scenes') return { kind: 'biome', form: 'scene' }
  if (t === 'asset' || t === 'assets') return given ? { kind: 'asset', assetType: given } : { kind: 'asset' }
  const sort = parseAssetType(t)
  return sort ? { kind: 'asset', assetType: sort } : undefined
}

// Just the kind ("engine" and "package" are assets now).
export const parseKind = (v: unknown): ItemKind | undefined => readKind(v)?.kind

// An item, as stored by any version, read the two-kind way.
export function kindOf(it: { kind?: unknown; assetType?: unknown }): { kind: ItemKind; assetType?: AssetType } {
  const k = readKind(it.kind, it.assetType)
  if (k) return k
  const t = parseAssetType(it.assetType)
  return t ? { kind: 'asset', assetType: t } : { kind: 'asset' }
}

// ---- The one rule: biomes and models only ----
// Evani.app only takes two things: biomes (whole worlds that carry their
// engines, HUD and code inside the biome folder, listed under "includes") and
// model assets (props and model packs, with their own textures and sounds).
// Engines, Code Packs, HUDs and loose textures, sounds or pictures are never
// published on their own: new items and new versions of those sorts are
// refused everywhere (the app's tools, the server, the website).
export const PUBLISHABLE_ASSET_TYPES: readonly AssetType[] = ['model']
export const ONLY_BIOMES_AND_MODELS = 'Evani.app only takes playgrounds (small interactive examples) and assets (models). Put engines, HUDs and code inside the playground that uses them.'
export const ONLY_BIOMES_AND_MODELS_FIX =
  'Put it inside the playground that uses it (in its own folder there) and list it under "includes" in the playground’s evani.json, e.g. {"name": "Destruction Engine", "type": "engine", "path": "engine/"}. Anyone who wants it downloads the playground and takes out what they need. Loose textures and sounds go inside the model or playground that uses them.'
// "hud", "HUDs", "head-up display": a HUD is code that draws over a world, never published by itself.
export const isHudWord = (v: unknown): boolean => typeof v === 'string' && /^(huds?|headup ?displays?|heads ?up ?displays?|ui ?overlays?)$/.test(v.trim().toLowerCase().replace(/[-_]/g, ''))
// Whether a kind and sort may be published (new items and new versions). An asset whose sort isn't
// known yet passes here: the upload check works the sort out from the files and refuses the rest.
export function isPublishable(it: { kind?: unknown; assetType?: unknown }): boolean {
  const k = readKind(it.kind, it.assetType)
  if (!k) return true
  return k.kind === 'biome' || !k.assetType || PUBLISHABLE_ASSET_TYPES.includes(k.assetType)
}
// The plain refusal for a stated kind or sort that is closed (an engine, a Code Pack, a HUD, loose
// textures, sounds or pictures), or '' when it may be published.
export function closedKindMessage(kind: unknown, assetType?: unknown): string {
  if (isHudWord(kind) || isHudWord(assetType)) return ONLY_BIOMES_AND_MODELS
  const k = readKind(kind, assetType) ?? (parseAssetType(assetType) ? { kind: 'asset' as const, assetType: parseAssetType(assetType) } : undefined)
  return k && !isPublishable(k) ? ONLY_BIOMES_AND_MODELS : ''
}

// What a biome says it carries inside its own folder ("includes" in evani.json): its engines,
// HUD, Code Packs, models and the rest, each with a name, a type, optionally the folder (or file)
// inside the biome where it lives, and a short role. Shown on the biome's page as "Included in
// this biome". "uses" stays for references to separate library items (a model asset).
export type IncludeType = 'engine' | 'hud' | 'codepack' | 'model' | 'texture' | 'sound' | 'image' | 'other'
export const INCLUDE_TYPES: readonly IncludeType[] = ['engine', 'hud', 'codepack', 'model', 'texture', 'sound', 'image', 'other']
export const INCLUDE_TYPE_NAMES: Record<IncludeType, { title: string; titles: string }> = {
  engine: { title: 'Engine', titles: 'Engines' },
  hud: { title: 'HUD', titles: 'HUDs' },
  codepack: { title: 'Code Pack', titles: 'Code Packs' },
  model: { title: 'Model', titles: 'Models' },
  texture: { title: 'Texture', titles: 'Textures' },
  sound: { title: 'Sound', titles: 'Sounds' },
  image: { title: 'Picture', titles: 'Pictures' },
  other: { title: 'Part', titles: 'Parts' }
}
// An include's type from what someone wrote ("engine", "HUD", "code", "models"); anything else is "other".
export function parseIncludeType(v: unknown): IncludeType {
  if (isHudWord(v)) return 'hud'
  if (typeof v === 'string' && /^(code|script|scripts|system|systems)$/.test(squash(v))) return 'codepack'
  return parseAssetType(v) ?? 'other'
}

// An engine or Code Pack: listed only once a published biome shows it (lists it under "uses").
// Older items only: no new engine or Code Pack can be published (see ONLY_BIOMES_AND_MODELS).
export const needsShowcase = (it: { kind?: unknown; assetType?: unknown }): boolean => {
  const k = kindOf(it)
  return k.kind === 'asset' && !!k.assetType && SHOWCASE_TYPES.includes(k.assetType)
}

// What people read for a kind and its sort, safe for old stored values: "Playground", "Scene", "Asset · Engine", "Asset".
export function kindTitleOf(kind: unknown, assetType?: unknown, form?: unknown): string {
  const k = readKind(kind, assetType)
  if (!k) return 'Item'
  if (k.kind === 'biome') return (k.form ?? parsePlaygroundForm(form)) === 'scene' ? SCENE_NAMES.title : 'Playground'
  return k.assetType ? `Asset · ${ASSET_TYPE_NAMES[k.assetType].title}` : 'Asset'
}
// In a sentence: "a biome", "an engine asset", "a Code Pack asset", "an asset".
export function kindWordOf(kind: unknown, assetType?: unknown, form?: unknown): string {
  const k = readKind(kind, assetType)
  if (!k) return 'an item'
  if (k.kind === 'biome') return (k.form ?? parsePlaygroundForm(form)) === 'scene' ? 'a scene' : 'a playground'
  return k.assetType ? `${ASSET_TYPE_NAMES[k.assetType].a} ${ASSET_TYPE_NAMES[k.assetType].word} asset` : 'an asset'
}

// Exactly one kind, or a plain reason why not: every item is one kind only.
// An array, several kinds in one string ("engine, biome", "engine and Code
// Pack"), an unknown word or nothing at all are refused, each with its own
// message. The old kinds still read: "engine" is an engine asset, "package" a
// Code Pack asset. Callers that work the kind out themselves treat {} as "not given".
export const ONE_KIND_SHORT = 'Every item is exactly one kind: a playground (a small interactive example of what can be created with the Evani.dev engine and the Evani.app library, with its engines, HUD and code inside; a game example, or a scene to fly around) or a model asset.'
export type OneKind = { kind: ItemKind; assetType?: AssetType; form?: PlaygroundForm }
const keyOfKind = (k: OneKind) => `${k.kind}:${k.assetType ?? ''}:${k.form ?? ''}`
export function readOneKind(v: unknown): OneKind | { problem: string } | Record<string, never> {
  if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) return {}
  if (Array.isArray(v)) {
    const ks = v.map((x) => readKind(x)).filter((k): k is OneKind => !!k)
    if (v.length === 1 && ks.length === 1) return ks[0]
    return { problem: `${ONE_KIND_SHORT} A list of kinds${v.length ? ` (${v.map((x) => String(x)).join(', ').slice(0, 80)})` : ''} isn’t allowed: choose the one that says what it does, and use tags or "uses" for the rest.` }
  }
  if (typeof v !== 'string') return { problem: `${ONE_KIND_SHORT} The kind must be one word, such as "playground" (not ${typeof v}).` }
  const one = readKind(v)
  if (one) return one
  const parts = v.split(/\s*(?:[,;/&+|]|\band\b|\bor\b)\s*/i).map((s) => s.trim()).filter(Boolean)
  const found = parts.map((p) => readKind(p)).filter((k): k is OneKind => !!k)
  const ks = [...new Map(found.map((k) => [keyOfKind(k), k])).values()]
  if (ks.length > 1)
    return { problem: `${ONE_KIND_SHORT} “${v.trim().slice(0, 60)}” names ${ks.length} kinds (${ks.map((k) => kindWordOf(k.kind, k.assetType).replace(/^an? /, '')).join(' and ')}): choose the one that says what it does, and use tags or "uses" for the rest.` }
  if (ks.length === 1 && parts.length === 1) return ks[0]
  return { problem: `${ONE_KIND_SHORT} “${v.trim().slice(0, 60)}” isn’t one of them: say "playground", "scene" or "asset" (a model).` }
}

export interface Licence {
  id: string
  name: string
  summary: string
  url?: string
  allowsFork: boolean
  open: boolean // new uploads and new versions may use it (anyone may use it for anything)
}

// Everything shared on Evani can be used by anyone for anything, as long as
// the credit line stays. New uploads and new versions choose one of the open
// licences (MIT is the default). The retired ones stay listed only so older
// items keep loading, showing and installing; a new version of such an item
// must switch to an open licence.
export const LICENCES: readonly Licence[] = [
  { id: 'MIT', name: 'MIT', summary: 'Anyone can use, change, share and sell it; keep the credit line.', url: 'https://opensource.org/license/mit', allowsFork: true, open: true },
  { id: 'CC0-1.0', name: 'CC0 (public domain)', summary: 'Anyone can use it for anything, no conditions.', url: 'https://creativecommons.org/publicdomain/zero/1.0/', allowsFork: true, open: true },
  { id: 'CC-BY-4.0', name: 'CC BY 4.0', summary: 'Anyone can use, change, share and sell it; credit the creator.', url: 'https://creativecommons.org/licenses/by/4.0/', allowsFork: true, open: true },
  { id: 'Apache-2.0', name: 'Apache 2.0', summary: 'Anyone can use, change, share and sell it; keep the notices.', url: 'https://www.apache.org/licenses/LICENSE-2.0', allowsFork: true, open: true },
  { id: 'CC-BY-SA-4.0', name: 'CC BY-SA 4.0 (retired)', summary: 'Credit the creator and share changes under the same licence. No longer offered for new uploads.', url: 'https://creativecommons.org/licenses/by-sa/4.0/', allowsFork: true, open: false },
  { id: 'EVANI-USE-ONLY', name: 'Use only (retired)', summary: 'Use it in your own projects; no forks or re-sharing. No longer offered for new uploads.', allowsFork: false, open: false }
]

// What new uploads may choose, MIT first (the default).
export const OPEN_LICENCES: readonly Licence[] = LICENCES.filter((l) => l.open)
export const DEFAULT_LICENCE = 'MIT'
export const OPEN_LICENCE_CHOICES = 'MIT, CC0, CC BY 4.0 or Apache-2.0'
export const OPEN_PROMISE = 'Everything shared on Evani can be used by anyone for anything, as long as the credit line stays.'
// Playgrounds carry the Evani.Dev engine runtime, which isn't a library item and keeps the engine's own licence.
export const ENGINE_RUNTIME_NOTE =
  'A playground’s own content and code are MIT (or the open licence its author chose); the Evani.Dev engine runtime inside it is MIT too (see its ENGINE-LICENSE.txt), so you can use, change and share it freely.'

export const licenceById = (id: unknown): Licence | undefined => LICENCES.find((l) => l.id === id)
// Whether new uploads and new versions may use this licence.
export const isOpenLicence = (id: unknown): boolean => licenceById(id)?.open === true

// maxBytes: the most any bundle can be (an engine asset; the others stop at 200 MB, see uploadRules.ts).
// A biome that needs installing shows a video of it running: MP4 or WebM, up to 60 MB and 2 minutes.
export const UPLOAD_LIMITS = {
  maxBytes: 300 * 1024 * 1024,
  maxImageBytes: 5 * 1024 * 1024,
  imageTypes: ['image/png', 'image/jpeg', 'image/webp'],
  maxVideoBytes: 60 * 1024 * 1024,
  maxVideoSeconds: 120,
  videoTypes: ['video/mp4', 'video/webm']
} as const
