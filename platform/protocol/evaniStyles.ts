// THE Evani art-style registry: the one list every style picker, filter, label, validator and brief in Evani.App reads.
//
// The owner (2026-11-28): "The styles in the tree area drop down should match our styles online and the styles the app in
// all locations the master list is https://evani.app/styles make sure all locations match, and I don't think we have to
// lose any of the blocks. I think photo real, basically, is cinematic realism. See, I think it's just that we haven't linked
// the names." And for a style with no clear match: "Fold it into the closest official style".
//
// Where the list comes from: the Styles page's own source, platform/site/style-gallery/styles.json (written by
// platform/scripts/styles-gallery-import.mjs; the live page is built from it). commonsStylePictures.ts is generated from that
// file (platform/scripts/styles-gallery-record.mjs), so the names and order here ARE the website's, at build time: nothing is
// fetched at runtime. tests/evaniStyles.test.mjs checks they are equal to the page's source.
//
// What this file adds is only the link table: the key each style is stored under (blocks, columns, saved pictures, the engine's
// `scene styles`), its old short name (the tab's old pick list and the generated reference-prompt wording), and every other
// name a style was ever saved or shown under. Stored keys are never rewritten: an old key resolves here, for display,
// filtering, counting and checks. A certified item ("<asset>@<style key>") keeps its key, prompt, scores and trust record.
//
// The Evani.commons tab can't import TypeScript: scripts/evani-styles-tab.mjs writes this registry into the tab as
// resources/builtin-tabs/evani-commons/evani-styles.js, and the test fails when that copy differs.
import { STYLE_PICTURES } from './commonsStylePictures.ts'

export interface EvaniStyle {
  id: string // WK24: the Styles page's id
  num: number // 24: its place on the Styles page
  name: string // Cinematic Realism: its name on the Styles page, exactly
  key: string // photoreal: the key blocks and columns are stored under (never changes)
  short: string // Realism: the old short name (the tab's old pick list; generated reference prompts keep using it)
  aliases: readonly string[] // every other name or key it was saved or shown under
}
export interface StyleFold {
  from: string // the old key
  label: string // what the app called it
  to: string // the Styles page id it folds into
  why: string // why that style is the closest
}

// The key and short name of each style on the Styles page, and its direct old names (an obvious match).
const LINKS: Readonly<Record<string, { key: string; short: string; also: readonly string[] }>> = {
  WK01: { key: 'toon', short: 'Toon', also: ['Toon / cel', 'Toon cel-shaded'] },
  WK02: { key: 'cosy', short: 'Cosy', also: ['cozy', 'Pastel cozy'] },
  WK03: { key: 'cel', short: 'Cel', also: ['celshaded'] },
  WK04: { key: 'anime', short: 'Anime', also: [] },
  WK05: { key: 'painterly', short: 'Painterly', also: [] },
  WK06: { key: 'lowpoly', short: 'Low-poly', also: ['Low-poly flat', 'Low-poly flat-shaded'] },
  WK07: { key: 'diorama', short: 'Diorama', also: ['Diorama tilt-shift'] },
  WK08: { key: 'voxel', short: 'Voxel', also: [] },
  WK09: { key: 'pixel', short: 'Pixel', also: [] },
  WK10: { key: 'pixelhd', short: 'Pixel HD', also: ['Pixel art', 'HD pixel art'] },
  WK11: { key: 'retro3d', short: 'Retro 3D', also: [] },
  WK12: { key: 'rubberhose', short: 'Rubber-hose', also: ['1930s rubber-hose cartoon'] },
  WK13: { key: 'storybook', short: 'Storybook', also: [] },
  WK14: { key: 'watercolour', short: 'Watercolour', also: ['watercolor'] },
  WK15: { key: 'ink', short: 'Ink', also: ['inkbrush'] },
  WK16: { key: 'gothic', short: 'Gothic', also: [] },
  WK17: { key: 'comic', short: 'Comic', also: ['Comic book'] },
  WK18: { key: 'paper', short: 'Paper', also: ['papercraft'] },
  WK19: { key: 'yarn', short: 'Yarn', also: [] },
  WK20: { key: 'clay', short: 'Clay', also: ['Claymation'] },
  WK21: { key: 'dither', short: 'Dither', also: [] },
  WK22: { key: 'silhouette', short: 'Silhouette', also: [] },
  WK23: { key: 'neon', short: 'Neon', also: [] },
  // The owner's own link (2026-11-28): "photo real, basically, is cinematic realism" (the tab already held them as one, v1.3.7).
  WK24: { key: 'photoreal', short: 'Realism', also: ['Photoreal', 'realistic', 'Gritty photoreal'] }
}

// Old styles with no clear match on the Styles page, each folded into the closest one (the owner: "Fold it into the closest
// official style"). Shown under that style; their stored key stays as it is. He can move any of them by changing `to`.
export const STYLE_FOLDS: readonly StyleFold[] = [
  { from: 'handpainted', label: 'Stylised / hand-painted', to: 'WK05', why: 'Hand-painted colour on 3D shapes is what Painterly 3D is.' },
  { from: 'stylizedpbr', label: 'Stylised PBR', to: 'WK01', why: 'Real glossy materials on chunky stylised shapes: closest to Bright Toon.' },
  { from: 'realpbr', label: 'Realistic PBR', to: 'WK24', why: 'Realistic materials and light: Cinematic Realism.' },
  { from: 'onebit', label: '1-bit monochrome', to: 'WK21', why: 'One colour on black or white, like Monochrome Dither.' },
  { from: 'handheld', label: 'Handheld 4-shade', to: 'WK09', why: 'Small-palette pixel art: Classic Pixel.' },
  { from: 'pixel8', label: '8-bit pixel', to: 'WK09', why: 'Chunky pixels and a small palette: Classic Pixel.' },
  { from: 'pixel16', label: '16-bit pixel', to: 'WK09', why: 'Hand-placed pixels and a limited palette: Classic Pixel.' },
  { from: 'isopixel', label: 'Isometric pixel', to: 'WK09', why: 'Pixel art seen from an angle: still Classic Pixel.' },
  { from: 'ascii', label: 'ASCII text-mode', to: 'WK21', why: 'One-colour shading made of marks: closest to Monochrome Dither.' },
  { from: 'vector', label: 'Glowing vector lines', to: 'WK23', why: 'Glowing edges on a dark ground: Neon Geometric.' },
  { from: 'flat', label: 'Flat geometric', to: 'WK06', why: 'Flat colour and simple shapes: Minimal Low-Poly.' },
  { from: 'synth2d', label: 'Neon synthwave 2D', to: 'WK23', why: 'Neon on a synthetic night: Neon Geometric.' },
  { from: 'cartoon2d', label: 'Cartoon 2D', to: 'WK01', why: 'A bright modern cartoon: Bright Toon.' },
  { from: 'anime2d', label: 'Anime 2D', to: 'WK04', why: 'Anime drawn flat is still Anime.' },
  { from: 'sketch', label: 'Hand-drawn sketch', to: 'WK17', why: 'Drawn lines doing the work: Comic Line Art.' },
  { from: 'watercolor2d', label: 'Watercolour 2D', to: 'WK14', why: 'Watercolour.' },
  { from: 'watercolor3d', label: 'Watercolour 3D', to: 'WK14', why: 'Watercolour.' },
  { from: 'papercut', label: 'Paper cutout', to: 'WK18', why: 'Cut paper: Papercraft.' },
  { from: 'paper3d', label: 'Papercraft 3D', to: 'WK18', why: 'Folded paper: Papercraft.' },
  { from: 'flashvector', label: 'Flash-era vector', to: 'WK17', why: 'Flat colour fields held by outlines: Comic Line Art.' },
  { from: 'prerendered', label: 'Pre-rendered isometric', to: 'WK07', why: 'A small rendered world seen from above at an angle: Miniature Diorama.' },
  { from: 'tabletop', label: 'Tabletop materials', to: 'WK07', why: 'A tabletop world of real materials: Miniature Diorama.' },
  { from: 'mode7', label: 'Mode-7 floor plane', to: 'WK09', why: 'A 16-bit console pixel look: Classic Pixel.' },
  { from: 'spriteroad', label: 'Sprite-scaling road', to: 'WK09', why: 'Scaled pixel sprites: Classic Pixel.' },
  { from: 'raycast', label: 'Raycast 2.5D', to: 'WK11', why: 'Early 3D with low-resolution textures: Retro Early-Console 3D.' },
  { from: 'hd2d', label: 'Pixel-art diorama', to: 'WK10', why: 'Pixel art in a lit 3D diorama is what Cinematic Pixel is.' },
  { from: 'side25', label: '2.5D side view', to: 'WK10', why: 'Pixel art with 3D depth and light: Cinematic Pixel.' },
  { from: 'ps1', label: 'Retro 32-bit', to: 'WK11', why: 'Retro Early-Console 3D.' },
  { from: 'n64', label: 'Retro 64-bit', to: 'WK11', why: 'Retro Early-Console 3D.' },
  { from: 'vhs', label: 'VHS horror', to: 'WK11', why: 'Murky, low-resolution and foggy: Retro Early-Console 3D.' },
  { from: 'toybrick', label: 'Toy brick', to: 'WK08', why: 'Built from small blocks like a scale model: Voxel.' },
  { from: 'felttoy', label: 'Felt and wood toys', to: 'WK19', why: 'Felt and fabric surfaces: Yarn / Fabric / Felt.' },
  { from: 'chibi', label: 'Chibi', to: 'WK04', why: 'Chibi is an anime way of drawing figures: Anime.' },
  { from: 'minimal3d', label: 'Untextured minimal', to: 'WK06', why: 'Few colours and plain surfaces: Minimal Low-Poly.' },
  { from: 'wireframe', label: 'Wireframe hologram', to: 'WK23', why: 'Glowing edges in the dark: Neon Geometric.' },
  { from: 'synth3d', label: 'Synthwave 3D', to: 'WK23', why: 'Neon on dark glossy shapes: Neon Geometric.' },
  { from: 'darkfantasy', label: 'Dark fantasy painterly', to: 'WK16', why: 'Dark shapes and gloomy depth: Gothic Hand-Drawn.' },
  { from: 'noir', label: 'Noir monochrome', to: 'WK22', why: 'Black shapes against light and fog: Silhouette and Atmosphere.' },
  { from: 'hatched', label: 'Ink hatching 3D', to: 'WK21', why: 'Hatched one-colour shading like an engraving: Monochrome Dither / Engraving.' }
]

// A style key or name folded for matching: lower case, letters and digits only, and a Styles page id with two digits.
export function styleSpell(key: unknown): string {
  const s = String(key ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')
  const wk = /^wk0*([0-9]{1,2})$/.exec(s)
  return wk ? `wk${wk[1].padStart(2, '0')}` : s
}

export const EVANI_STYLES: readonly EvaniStyle[] = STYLE_PICTURES.map((p, i) => {
  const link = LINKS[p.id]
  if (!link) throw new Error(`evaniStyles: the Styles page has ${p.id} (${p.name}) and the link table has no entry for it`)
  const folds = STYLE_FOLDS.filter((f) => f.to === p.id).flatMap((f) => [f.from, f.label])
  const aliases = [...new Set([...p.keys, link.short, ...link.also, ...folds].filter((a) => a !== link.key))]
  return Object.freeze({ id: p.id, num: i + 1, name: p.name, key: link.key, short: link.short, aliases: Object.freeze(aliases) })
})

const BY_SPELL = new Map<string, EvaniStyle>()
for (const s of EVANI_STYLES) for (const k of [s.key, s.id, s.name, s.short, ...s.aliases]) if (!BY_SPELL.has(styleSpell(k))) BY_SPELL.set(styleSpell(k), s)

// The Styles page style any key or name resolves to (stored key, id, page name, old short name, old name, a folded style);
// null for a key no style has (a code item's "code", the owner's own "custom-…" styles: those are Community, not on the page).
export const evaniStyleOf = (key: unknown): EvaniStyle | null => BY_SPELL.get(styleSpell(key)) ?? null
// The name to show for a style key: the Styles page's name, else the key itself.
export const evaniStyleName = (key: unknown): string => evaniStyleOf(key)?.name ?? String(key ?? '')
// The stored key of the style a key resolves to (for filtering and counting: "realism" and "photoreal" count together).
export const evaniStyleKey = (key: unknown): string => evaniStyleOf(key)?.key ?? String(key ?? '')
// The word a generated reference prompt uses for a style key: its old short name ("Toon", "Pixel HD"), "Photoreal" for
// photoreal, a folded style's old label, else the key. So prompts made from the template read exactly as before this
// registry; names on screen and in briefs are the Styles page's (evaniStyleName). The same rule as the tab's evaniPromptWord.
export function evaniPromptWord(key: unknown): string {
  const fold = STYLE_FOLDS.find((f) => f.from === styleSpell(key))
  if (fold) return fold.label
  const s = evaniStyleOf(key)
  return !s ? String(key ?? '') : s.key === 'photoreal' ? 'Photoreal' : s.short
}
