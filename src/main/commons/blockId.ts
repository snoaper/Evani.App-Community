// Evani.commons: one id per block (25 Nov 2026, Evani.Dev columns 76 and 112). A catalogue material has two spellings:
//
//   material-<category>-<subcategory>-<name>   the long key: the tab's columns, the migration, and Evani.app's items
//                                              (material-land-soil-soil-dark-loam@voxel is live under it; sendkind.js libKey)
//   material-<name>                            the short key: the engine's library feature and counter (`commons stats`)
//
// The engine counts both as one heap (Evani.Dev tools/xtask/src/commons_stats.rs `counter_key`, through
// commons_load.rs `material_key_form`), but Evani.App took them for two blocks: the Mountain ranges tree (short keys,
// tree.ts) built material-snow-fresh-powder@photoreal as column 112 while column 76 already had
// material-land-snow-ice-ground-snow-fresh-powder@photoreal, and both would have been sent as two Community items.
//
// So a block has one canonical id, the long key (what Evani.app's live items already use), and the short key is an alias
// of it, mapped the engine's way from the checkout's own catalogue (catalog/materials/materials.json): a short key is
// the first row whose name slug it is (the short form wins over a long one that happens to spell the same, as the engine
// says); a long key is the row whose category, subcategory and name slugs it is. Anything else (a model, a mix, a
// mechanic, a material the catalogue has no row for) is its own id. Pure reading; no Electron.

import fs from 'node:fs'
import path from 'node:path'

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// The engine's name slug (commons_load.rs name_slug): letters and digits, lower case, anything else one '-'.
export function nameSlug(name: string): string {
  let out = ''
  for (const ch of name) {
    if (/^[A-Za-z0-9]$/.test(ch)) out += ch.toLowerCase()
    else if (out !== '' && !out.endsWith('-')) out += '-'
  }
  return out.replace(/-+$/, '')
}

// Every spelling of a catalogue material's asset -> its canonical asset (the long key); and the catalogue id
// (`ground.snow.fresh`, as blocks.json names it after `material:`) -> the canonical asset.
export interface BlockForms {
  canonical: Map<string, string>
  byId: Map<string, string>
}
export const NO_FORMS: BlockForms = { canonical: new Map(), byId: new Map() }

// The long key of one catalogue row, or null when it has no name.
export function longKeyOf(row: { category?: unknown; subcategory?: unknown; name?: unknown }): string | null {
  const name = typeof row.name === 'string' ? nameSlug(row.name) : ''
  if (name === '') return null
  const parts = [row.category, row.subcategory, null].map((p) => (typeof p === 'string' ? nameSlug(p) : '')).filter((p) => p !== '')
  return `material-${[...parts, name].join('-')}`
}

// The forms of a material catalogue (its `rows`).
export function blockForms(materials: unknown): BlockForms {
  const rows = isObj(materials) && Array.isArray(materials.rows) ? materials.rows.filter(isObj) : []
  const canonical = new Map<string, string>()
  const byId = new Map<string, string>()
  // Long keys first, then short ones: a short key is the first row with that name (the engine's `find`), and it wins over
  // a long key that happens to spell the same.
  const short = new Map<string, string>()
  for (const r of rows) {
    const long = longKeyOf(r)
    if (long === null) continue
    if (!canonical.has(long)) canonical.set(long, long)
    if (typeof r.id === 'string' && r.id !== '' && !byId.has(r.id)) byId.set(r.id, long)
    const s = `material-${nameSlug(r.name as string)}`
    if (!short.has(s)) short.set(s, long)
  }
  for (const [s, long] of short) canonical.set(s, long)
  return { canonical, byId }
}

// The checkout's forms, read again only when its catalogue file changed.
const read = new Map<string, { mtime: number; size: number; forms: BlockForms }>()
export function readBlockForms(projectDir: string): BlockForms {
  if (typeof projectDir !== 'string' || projectDir === '') return NO_FORMS
  const file = path.join(projectDir, 'catalog', 'materials', 'materials.json')
  try {
    const st = fs.statSync(file)
    const was = read.get(file)
    if (was && was.mtime === st.mtimeMs && was.size === st.size) return was.forms
    const forms = blockForms(JSON.parse(fs.readFileSync(file, 'utf8')))
    read.set(file, { mtime: st.mtimeMs, size: st.size, forms })
    return forms
  } catch {
    return NO_FORMS
  }
}

// A block's canonical id ("<asset>@<style>", or a bare asset).
export function canonicalBlock(forms: BlockForms, block: string): string {
  if (typeof block !== 'string') return block
  const at = block.lastIndexOf('@')
  const asset = at < 0 ? block : block.slice(0, at)
  if (!asset.startsWith('material-')) return block
  const to = forms.canonical.get(asset)
  return to === undefined || to === asset ? block : at < 0 ? to : `${to}${block.slice(at)}`
}

// Are two ids one block?
export function sameBlock(forms: BlockForms, a: string, b: string): boolean {
  return a === b || canonicalBlock(forms, a) === canonicalBlock(forms, b)
}

// Is this id an alias (another spelling of a block whose canonical id differs)?
export function isAlias(forms: BlockForms, block: string): boolean {
  return canonicalBlock(forms, block) !== block
}

// Every spelling of a block, its canonical id first (the ids its records may be kept under).
export function formsOf(forms: BlockForms, block: string): string[] {
  const canon = canonicalBlock(forms, block)
  const at = canon.lastIndexOf('@')
  const asset = at < 0 ? canon : canon.slice(0, at)
  const style = at < 0 ? '' : canon.slice(at)
  const out = [canon]
  for (const [form, to] of forms.canonical) if (to === asset && form !== asset) out.push(`${form}${style}`)
  if (!out.includes(block)) out.push(block)
  return out
}

// The engine's own word on a block's id (Evani.Dev m1-foundation 3a4730ca, one name per block): every --json answer
// that names a block (pack, fold, import) carries `block_id: { given, canonical, feature, aliased }`, and its canonical
// id is the block's name. Read strictly; anything else is null (an older engine says nothing, and is read as before).
export interface EngineBlockId {
  given: string
  canonical: string
  feature: string | null
  aliased: boolean
}
const BLOCK_ID_RE = /^[a-z0-9][a-z0-9-]{0,159}(@[a-z0-9][a-z0-9-]{0,39})?$/
export function readEngineBlockId(v: unknown): EngineBlockId | null {
  if (!isObj(v)) return null
  const { given, canonical, feature, aliased } = v
  if (typeof given !== 'string' || !BLOCK_ID_RE.test(given) || typeof canonical !== 'string' || !BLOCK_ID_RE.test(canonical) || typeof aliased !== 'boolean') return null
  if (feature !== undefined && feature !== null && (typeof feature !== 'string' || feature.length > 200)) return null
  return { given, canonical, feature: typeof feature === 'string' ? feature : null, aliased }
}
