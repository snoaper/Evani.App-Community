// Evani.commons: a block's tree of building blocks, read from the engine checkout the way the engine reads it (tab
// 1.5.133, the owner's "start Mountain ranges build tree on Photoreal").
//
//   catalog/procedural/blocks.json      `needs`: asset -> [{ block }] (an asset, `material:<id>` or a `planned:<name>` grouping)
//   catalog/procedural/library.json     the library's assets (`categories[].assets[].feature`)
//   catalog/materials/materials.json    the material catalogue (`rows[]`: { id, name })
//
// The same rules as the engine's own count (Evani.Dev tools/xtask/src/commons_stats.rs `linked_blocks`, `block_key`):
// a composite is made from its direct needs, walking through `planned:` groupings (eight levels at most); a material's
// block is `material-<its name as a slug>`. So the blocks a composite's online check finds are the blocks the engine
// links when it builds it (the proof's `stats.linked`, step A-8). A material's block is named by its one canonical id,
// the catalogue's long key (blockId.ts: `material-<category>-<subcategory>-<name>`, what Evani.app's items use); the
// engine's short `material-<name>` is an alias of it, so a tree finds the column a block already has (25 Nov 2026:
// the Mountain ranges tree built its own snow, column 112, beside column 76's).
//
// Nothing is guessed or faked (the owner's rule 6): a need the engine has nothing to build from (an asset the library
// does not list, a material the catalogue has no row for, a `planned:` grouping with no needs of its own) is a missing
// block. It is named with its reason, and every block above it is left out of the run (it would be built without it).
//
// Pure reading: no writes, no engine command. index.ts and treeRun.ts use it.

import fs from 'node:fs'
import path from 'node:path'
import { BLOCK_RE } from '../../shared/commonsRecords.ts'
import { blockForms, canonicalBlock, nameSlug, NO_FORMS } from './blockId.ts'
import type { BlockForms } from './blockId.ts'

export { nameSlug }

const PLANNED = 'planned:'
const MATERIAL = 'material:'
const MAX_DEPTH = 8
const MAX_BLOCKS = 200

export interface Missing {
  block: string
  why: string
}
export interface TreePlan {
  root: string
  style: string
  // Every block of the tree that can be built, leaves first, each after all the blocks it is made from.
  order: string[]
  // Each composite's blocks (the keys its online check looks for).
  parts: Record<string, string[]>
  // The needs the engine has nothing to build from.
  missing: Missing[]
  // Blocks not built because something under them is missing: block -> the missing needs under it.
  blocked: { block: string; needs: string[] }[]
}
export type TreeAnswer = { ok: true; plan: TreePlan } | { ok: false; code: 'no-tree' | 'no-block'; words: string }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const readJson = (file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}
export interface Catalogue {
  needs: Record<string, string[]>
  assets: Set<string>
  // A material's catalogue id -> its block's canonical asset (the long key).
  materials: Map<string, string>
  // Every spelling of a material's asset -> its canonical one (blockId.ts). Left out: none (an older caller's catalogue).
  forms?: BlockForms
}
// The checkout's three catalogue files; null when blocks.json is not there (an engine from before blocks).
export function readCatalogue(projectDir: string): Catalogue | null {
  const blocks = readJson(path.join(projectDir, 'catalog', 'procedural', 'blocks.json'))
  if (!isObj(blocks) || !isObj(blocks.needs)) return null
  const needs: Record<string, string[]> = {}
  for (const [asset, list] of Object.entries(blocks.needs)) {
    needs[asset] = Array.isArray(list) ? list.map((n) => (isObj(n) && typeof n.block === 'string' ? n.block : null)).filter((b): b is string => b !== null && b !== '') : []
  }
  const assets = new Set<string>()
  const lib = readJson(path.join(projectDir, 'catalog', 'procedural', 'library.json'))
  for (const c of isObj(lib) && Array.isArray(lib.categories) ? lib.categories : []) {
    for (const a of isObj(c) && Array.isArray(c.assets) ? c.assets : []) if (isObj(a) && typeof a.feature === 'string') assets.add(a.feature)
  }
  const forms = blockForms(readJson(path.join(projectDir, 'catalog', 'materials', 'materials.json')))
  return { needs, assets, materials: new Map(forms.byId), forms }
}

// One need as a block's asset key, or why there is none.
function keyOf(cat: Catalogue, need: string): { key: string } | Missing {
  if (need.startsWith(MATERIAL)) {
    const key = cat.materials.get(need.slice(MATERIAL.length))
    return key ? { key } : { block: need, why: 'the material catalogue has no row for it' }
  }
  if (cat.assets.has(need)) return { key: need }
  return { block: need, why: 'the engine’s library has no such asset' }
}
const isMaterialKey = (cat: Catalogue, asset: string): boolean => asset.startsWith('material-') && ((cat.forms ?? NO_FORMS).canonical.has(asset) || [...cat.materials.values()].includes(asset))
// A block's canonical id in this catalogue (an alias becomes the block it names).
export function canonicalOf(cat: Catalogue | null, block: string): string {
  return cat === null ? block : canonicalBlock(cat.forms ?? NO_FORMS, block)
}

// A block's direct parts (asset keys), walking through `planned:` groupings, and the needs under it that are missing.
export function directParts(cat: Catalogue, asset: string): { parts: string[]; missing: Missing[] } {
  const parts: string[] = []
  const missing: Missing[] = []
  const walk = (id: string, depth: number): void => {
    if (depth > MAX_DEPTH) return
    for (const need of cat.needs[id] ?? []) {
      if (need.startsWith(PLANNED)) {
        if (!(cat.needs[need] ?? []).length) {
          if (!missing.some((m) => m.block === need)) missing.push({ block: need, why: 'it is planned, with nothing in the engine to build it from yet' })
        } else walk(need, depth + 1)
        continue
      }
      const k = keyOf(cat, need)
      if ('why' in k) {
        if (!missing.some((m) => m.block === k.block)) missing.push(k)
      } else if (k.key !== asset && !parts.includes(k.key)) parts.push(k.key)
    }
  }
  walk(asset, 0)
  return { parts, missing }
}

// The blocks a composite is built from, as keys in its style (sync's `parts`): none for a leaf.
export function partsOf(cat: Catalogue, block0: string): string[] {
  const block = canonicalOf(cat, block0)
  const at = block.lastIndexOf('@')
  if (at < 1) return []
  const style = block.slice(at + 1)
  return directParts(cat, block.slice(0, at))
    .parts.map((p) => `${p}@${style}`)
    .filter((k) => BLOCK_RE.test(k))
}

// The whole tree under `root` ("<asset>@<style>"), leaves first.
export function treeOf(cat: Catalogue | null, root0: string): TreeAnswer {
  const root = canonicalOf(cat, root0)
  if (cat === null) return { ok: false, code: 'no-tree', words: 'This engine checkout has no building-block catalogue (catalog/procedural/blocks.json), so it has no tree to build' }
  const at = root.lastIndexOf('@')
  if (typeof root !== 'string' || !BLOCK_RE.test(root) || at < 1) return { ok: false, code: 'no-block', words: 'A tree is named by its top block as "<asset>@<style>"' }
  const asset = root.slice(0, at)
  const style = root.slice(at + 1)
  if (!cat.assets.has(asset) && !isMaterialKey(cat, asset) && !Object.hasOwn(cat.needs, asset)) {
    return { ok: false, code: 'no-block', words: `${asset} is not a block of this engine checkout (not in its library, its materials or its building-block catalogue)` }
  }
  const order: string[] = []
  const parts: Record<string, string[]> = {}
  const missing: Missing[] = []
  const blocked: { block: string; needs: string[] }[] = []
  // The missing needs under each block (itself and below), to leave out every block above one.
  const under = new Map<string, string[]>()
  const visiting = new Set<string>()
  const visit = (a: string, depth: number): string[] => {
    if (under.has(a)) return under.get(a) as string[]
    if (visiting.has(a) || depth > MAX_DEPTH * 4 || under.size >= MAX_BLOCKS) return []
    visiting.add(a)
    const own = directParts(cat, a)
    const below = new Set<string>()
    for (const m of own.missing) {
      below.add(m.block)
      if (!missing.some((x) => x.block === m.block)) missing.push(m)
    }
    for (const p of own.parts) for (const m of visit(p, depth + 1)) below.add(m)
    visiting.delete(a)
    const key = `${a}@${style}`
    const list = [...below]
    under.set(a, list)
    if (own.parts.length) parts[key] = own.parts.map((p) => `${p}@${style}`)
    if (list.length) blocked.push({ block: key, needs: list })
    else if (BLOCK_RE.test(key)) order.push(key)
    return list
  }
  visit(asset, 0)
  return { ok: true, plan: { root, style, order, parts, missing, blocked } }
}
