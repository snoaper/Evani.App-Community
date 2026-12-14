// Evani.commons: the pure, browser-safe rules (no Node imports at all). The triangle budgets and a category's
// catalogue class live here, apart from protocol/commons.ts (which reads ZIPs with node:zlib and signs with node:crypto),
// so the app's renderer (src/shared/commons.ts) can use them without bundling Node built-ins. protocol/commons.ts
// re-exports every name here, so existing importers are unchanged.

export type RefClass = 'object' | 'scene' | 'behaviour'

// Triangle budgets by what the asset is and the quality tier it is measured at (the owner, 2026-11-08, through
// Evani.Dev: "ok update limits to distinguish between objects and landscapes etc.."). The one table: the server's
// geometry check uses it, and Evani.Dev's packer preflight reads the same numbers. Set against the engine's tier
// files (Evani.Dev assets/tiers/*.json, max_triangles for the whole frame: Low 100k, Medium 400k, High 2M,
// Ultra 6M): a landscape may take half the frame at Low and Medium, a quarter at High and a sixth at Ultra, so
// the player, props and effects keep the rest; a sky, atmosphere or water surface (mostly drawn by the graphics
// card, its mesh a dome or a displaced grid) gets half a landscape's. An object keeps the upload rules' flat
// 100,000. The count is the asset's whole generated mesh (kit.proc_field.stats) at the tier the render ran at.
export type QualityTier = 'low' | 'medium' | 'high' | 'ultra'
export const QUALITY_TIERS: readonly QualityTier[] = ['low', 'medium', 'high', 'ultra']
export const TIER_LABELS: Record<QualityTier, string> = { low: 'Low', medium: 'Medium', high: 'High', ultra: 'Ultra' }
// The tier the server's check renders at: asset-shoot.mjs's default (--tier high), which the worker doesn't change.
export const COMMONS_RENDER_TIER: QualityTier = 'high'
export type BudgetKind = 'object' | 'landscape' | 'sky-water'
export const BUDGET_KIND_LABELS: Record<BudgetKind, string> = { object: 'an object', landscape: 'a landscape', 'sky-water': 'a sky, atmosphere or water surface' }
export const TRIANGLE_BUDGETS: Record<BudgetKind, Record<QualityTier, number>> = {
  object: { low: 100_000, medium: 100_000, high: 100_000, ultra: 100_000 },
  landscape: { low: 50_000, medium: 200_000, high: 500_000, ultra: 1_000_000 },
  'sky-water': { low: 25_000, medium: 100_000, high: 250_000, ultra: 500_000 }
}

// Which budget an asset gets, from its catalogue class only (ref_classes.json via the server's item record, or for a
// new Community item its category's catalogue default: catalogueRefClassOf), never from anything the uploader
// declares. A scene asset is a landscape, except a sky or a still-water surface; a river, shoreline or waterfall
// carves the land, so it is a landscape. An object, a behaviour or an unknown class: the object budget.
const LANDFORM_WATER = /(^|-)(rivers?|shores?|shorelines?|coasts?|coastlines?|waterfalls?|deltas?|estuar(y|ies)|streams?|creeks?)(-|$)/
export function budgetKindOf(o: { refClass?: string | null; category?: string | null; asset?: string | null }): BudgetKind {
  if (o.refClass !== 'scene') return 'object'
  const cat = (o.category ?? '').toLowerCase()
  if (/^(sky|skies|atmosphere|weather|clouds?|fog|mist)$/.test(cat)) return 'sky-water'
  if (/^(water|ocean|sea|lakes?)$/.test(cat)) return LANDFORM_WATER.test((o.asset ?? '').toLowerCase()) ? 'landscape' : 'sky-water'
  return 'landscape'
}

export const triangleBudget = (kind: BudgetKind, tier: QualityTier = COMMONS_RENDER_TIER): number => (TRIANGLE_BUDGETS[kind] ?? TRIANGLE_BUDGETS.object)[tier] ?? TRIANGLE_BUDGETS.object[tier]

export function triangleProblem(triangles: number, budget: { kind: BudgetKind; tier: QualityTier } = { kind: 'object', tier: COMMONS_RENDER_TIER }): string | null {
  const limit = triangleBudget(budget.kind, budget.tier)
  if (!(triangles > limit)) return null
  const n = (x: number) => x.toLocaleString('en-GB')
  return `The asset has ${n(triangles)} triangles; the limit for ${BUDGET_KIND_LABELS[budget.kind] ?? 'an object'} at the ${TIER_LABELS[budget.tier] ?? budget.tier} tier is ${n(limit)}.`
}

// Evani.Dev's category defaults (library.json `ref_class` per category, ref_classes.json `categories`), for a new
// Community item whose package doesn't say: everything else is an object.
export const CATEGORY_SCENES: Record<string, { fov: number; horizon: string }> = {
  terrain: { fov: 60, horizon: 'on the upper third' },
  water: { fov: 60, horizon: 'on the upper third' },
  sky: { fov: 75, horizon: 'along the bottom fifth' },
  roads: { fov: 60, horizon: 'on the upper third' }
}

// A new Community item's catalogue class, from its category alone (ref_classes.json's categories): what the triangle
// budget goes by, so a package's own ref_class can't buy a bigger budget.
export const catalogueRefClassOf = (category: string): RefClass => (CATEGORY_SCENES[category] ? 'scene' : 'object')
