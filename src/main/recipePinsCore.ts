// Game recipes (src/shared/recipe.ts, Bible TOOL-42): the Evani.commons blocks pinned to each project's orchestrator chat,
// what went to the orchestrator last, and the recipes saved on this PC. A tab pins and unpins blocks with
// evani.chat.pin({ block, ... }) / unpin({ block }) from the owner's real click (finishedCardsCore.ts routes those here);
// the window removes, clears, restores, saves and pins saved recipes from the owner's own clicks (finishedCards.ts).
// A pin is the block's id only: the version approved on evani.app is looked up when it is shown or sent (approvedOf, the
// library copy on this PC), never stored as the recipe's meaning, and nothing here changes a block, a version or a score.
// The recipe is also written to the project's .evani/recipes/current.json so the agent can read it again.
// No Electron: tests/recipePins.test.mjs runs it with a temp folder.

import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomicSync } from './atomicWriteCore'
import {
  RECIPE_FILE,
  cleanBlocks,
  cleanRecipeName,
  isBlockId,
  readBlockPin,
  recipeKindOf,
  recipeFileBody,
  type RecipeBlock,
  type RecipeBlockView,
  type RecipeSent,
  type RecipeView,
  type SavedRecipe
} from '../shared/recipe'
import { compareRecipe, parseCommonsLock, COMMONS_LOCK_FILE } from '../shared/commonsLock'
import { readCatalogue } from './commonsLiveCore'
import { canonStyle } from './commonsGlobalCore'

// What the library copy on this PC (commons-global/live/catalogue.json, commonsLiveCore.ts) says is approved (live) on
// evani.app for each block, by asset@style: the version's ref and the library's name, kind and category. Only a published
// version counts: a local, kept or turned-down one is never in this copy.
export type ApprovedIndex = Map<string, { ref: string | null; name?: string; kind?: string; category?: string; sha?: string }>
export function approvedIndexOf(body: unknown): ApprovedIndex {
  const out: ApprovedIndex = new Map()
  const cat = readCatalogue(body)
  const list = cat && Array.isArray(cat.official) ? cat.official : []
  for (const it of list) {
    if (!it || typeof it !== 'object') continue
    const asset = typeof it.asset === 'string' ? it.asset : ''
    const style = canonStyle(typeof it.style === 'string' ? it.style : '')
    const id = `${asset}@${style}`
    if (!isBlockId(id)) continue
    const p = it.published && typeof it.published === 'object' ? it.published : null
    const v = p && typeof p.version_id === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(p.version_id) ? p.version_id : null
    out.set(id, { ref: v ? `${id}#${v}` : null, name: typeof it.name === 'string' ? it.name.slice(0, 120) : undefined, kind: typeof it.block_kind === 'string' ? it.block_kind.slice(0, 40) : undefined, category: typeof it.category === 'string' ? it.category.slice(0, 120) : undefined, sha: typeof it.reference_sha256 === 'string' && /^[0-9a-f]{64}$/.test(it.reference_sha256) ? it.reference_sha256 : undefined })
  }
  return out
}
// A pinned id in an older style name (an alias such as cinematic-realism) is looked up under the style the library uses.
export const lookupId = (block: string): string => {
  const at = block.lastIndexOf('@')
  return at < 0 ? block : `${block.slice(0, at)}@${canonStyle(block.slice(at + 1))}`
}

export interface RecipeDeps {
  dataDir: string
  now(): number
  newId(): string
  // The version approved (live) on evani.app for a block now, from the library copy on this PC: its ref
  // (asset@style#hash12) and the library's name and kind for it; null: none is approved, or the copy doesn't know it.
  approvedOf(block: string): { ref: string | null; name?: string; kind?: string; category?: string } | null
  projectRoot(projectId: string): string | null
  changed(projectId: string): void
}

interface ProjectRecipe {
  blocks: RecipeBlock[]
  name: string | null
  savedAt: number | null
  sent: RecipeSent | null
}

const MAX_SAVED = 500
const MAX_BLOCKS = 5000 // no limit the owner meets: only a guard against a runaway tab

export function createRecipePins(deps: RecipeDeps) {
  const dir = path.join(deps.dataDir, 'recipe-pins')
  const savedFile = path.join(dir, 'saved-recipes.json')
  const stores = new Map<string, ProjectRecipe>()
  let saved: SavedRecipe[] | null = null
  const fileOf = (projectId: string) => path.join(dir, `${projectId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'project'}.json`)

  function load(projectId: string): ProjectRecipe {
    let s = stores.get(projectId)
    if (s) return s
    s = { blocks: [], name: null, savedAt: null, sent: null }
    try {
      const raw = JSON.parse(fs.readFileSync(fileOf(projectId), 'utf8'))
      if (raw && typeof raw === 'object') {
        s.blocks = cleanBlocks(raw.blocks)
        s.name = cleanRecipeName(raw.name) || null
        s.savedAt = typeof raw.savedAt === 'number' ? raw.savedAt : null
        s.sent = readSent(raw.sent)
      }
    } catch {
      /* none yet, or unreadable: start empty */
    }
    stores.set(projectId, s)
    return s
  }
  function readSent(v: unknown): RecipeSent | null {
    if (!v || typeof v !== 'object') return null
    const o = v as Record<string, unknown>
    const blocks = (Array.isArray(o.blocks) ? o.blocks : []).filter((b) => b && typeof b === 'object' && isBlockId((b as { block?: unknown }).block)).map((b) => ({ block: (b as { block: string }).block, approved: typeof (b as { approved?: unknown }).approved === 'string' ? (b as { approved: string }).approved : null }))
    return { blocks, session: typeof o.session === 'string' ? o.session : null, name: typeof o.name === 'string' ? o.name : null, at: typeof o.at === 'number' ? o.at : 0 }
  }
  function save(projectId: string, wrote = true): void {
    const s = load(projectId)
    fs.mkdirSync(dir, { recursive: true })
    writeFileAtomicSync(fileOf(projectId), JSON.stringify(s))
    if (wrote) writeProjectFile(projectId)
  }
  function savedList(): SavedRecipe[] {
    if (saved) return saved
    saved = []
    try {
      const raw = JSON.parse(fs.readFileSync(savedFile, 'utf8'))
      for (const r of Array.isArray(raw?.recipes) ? raw.recipes : []) {
        const name = cleanRecipeName(r?.name)
        const blocks = [...new Set((Array.isArray(r?.blocks) ? r.blocks : []).filter(isBlockId))] as string[]
        if (typeof r?.id === 'string' && name && blocks.length) saved.push({ id: r.id.slice(0, 80), name, blocks, savedAt: typeof r.savedAt === 'number' ? r.savedAt : 0 })
      }
    } catch {
      /* none yet */
    }
    return saved
  }
  function keepSaved(): void {
    fs.mkdirSync(dir, { recursive: true })
    writeFileAtomicSync(savedFile, JSON.stringify({ recipes: savedList() }))
  }

  // A block as it is shown and sent: the library's name and kind fill what the tab didn't say; the approved version now.
  function viewOf(b: RecipeBlock): RecipeBlockView {
    const a = deps.approvedOf(b.block)
    return { ...b, name: b.name || a?.name || b.block, kind: b.kind || recipeKindOf(a?.kind) || '', category: b.category || a?.category || '', approved: a?.ref ?? null }
  }
  const blocksView = (projectId: string): RecipeBlockView[] => load(projectId).blocks.map(viewOf)

  // The recipe file in the project, for the agent to read again (only once something was pinned there).
  function writeProjectFile(projectId: string): string | null {
    const root = deps.projectRoot(projectId)
    if (!root) return null
    const s = load(projectId)
    const file = path.join(root, ...RECIPE_FILE.split('/'))
    if (!s.blocks.length && !fs.existsSync(file)) return null
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      writeFileAtomicSync(file, recipeFileBody(blocksView(projectId), { name: s.name, savedAt: s.savedAt, now: deps.now() }))
      return RECIPE_FILE
    } catch {
      return null
    }
  }
  function lockOf(projectId: string, blocks: RecipeBlockView[]): RecipeView['lock'] {
    const root = deps.projectRoot(projectId)
    if (!root || !blocks.length) return null
    let text: string
    try {
      text = fs.readFileSync(path.join(root, COMMONS_LOCK_FILE), 'utf8')
    } catch {
      return null
    }
    const r = compareRecipe(parseCommonsLock(text), blocks.map((b) => b.block), Object.fromEntries(blocks.map((b) => [b.block, b.approved])))
    return { used: r.used.length, notUsed: r.notUsed.length, newer: r.newer.length }
  }

  function changed(projectId: string): void {
    save(projectId)
    deps.changed(projectId)
  }

  // ---- The tab's calls (from the owner's real click; finishedCardsCore.ts checked the click) ----

  function pin(projectId: string, params: unknown): { ok: true; changed: boolean; count: number } | { ok: false; reason: string } {
    const r = readBlockPin(params)
    if (!r.ok) return r
    const s = load(projectId)
    const had = s.blocks.find((b) => b.block === r.pin.block)
    if (had) {
      // Pinned again: the tab's newer words fill in (a name it didn't know before).
      const next = { ...had, name: r.pin.name || had.name, kind: r.pin.kind || had.kind, category: r.pin.category || had.category }
      if (JSON.stringify(next) === JSON.stringify(had)) return { ok: true, changed: false, count: s.blocks.length }
      Object.assign(had, next)
      changed(projectId)
      return { ok: true, changed: true, count: s.blocks.length }
    }
    if (s.blocks.length >= MAX_BLOCKS) return { ok: false, reason: `At most ${MAX_BLOCKS} blocks can be pinned to one chat.` }
    s.blocks.push({ ...r.pin, at: deps.now() })
    changed(projectId)
    return { ok: true, changed: true, count: s.blocks.length }
  }
  function unpin(projectId: string, block: unknown): { ok: true; changed: boolean; count: number } | { ok: false; reason: string } {
    if (!isBlockId(block)) return { ok: false, reason: 'block must be the block’s id, like water-oceans@photoreal.' }
    const s = load(projectId)
    const before = s.blocks.length
    s.blocks = s.blocks.filter((b) => b.block !== block)
    if (s.blocks.length === before) return { ok: true, changed: false, count: before }
    if (!s.blocks.length) s.name = null
    changed(projectId)
    return { ok: true, changed: true, count: s.blocks.length }
  }
  // What evani.chat.pins() gives a tab: the project's pinned blocks (ids and names), whichever tab pinned them.
  const pinsForTab = (projectId: string): { block: string; name: string; at: string }[] => load(projectId).blocks.map((b) => ({ block: b.block, name: b.name, at: new Date(b.at).toISOString() }))

  // ---- The owner's clicks in the window ----

  // Clear all: the removed set comes back for the window's undo.
  function clear(projectId: string): RecipeBlock[] {
    const s = load(projectId)
    const gone = s.blocks
    if (!gone.length) return []
    s.blocks = []
    s.name = null
    s.savedAt = null
    changed(projectId)
    return gone
  }
  // Undo of a clear or a removal: the blocks back (any pinned since stay; duplicates ignored).
  function restore(projectId: string, blocks: unknown, name?: unknown): number {
    const s = load(projectId)
    const have = new Set(s.blocks.map((b) => b.block))
    const back = cleanBlocks(blocks).filter((b) => !have.has(b.block))
    if (!back.length) return 0
    s.blocks = [...back, ...s.blocks].sort((a, b) => a.at - b.at)
    if (!s.name && typeof name === 'string') s.name = cleanRecipeName(name) || null
    changed(projectId)
    return back.length
  }
  function saveRecipe(projectId: string, rawName: unknown): { ok: true; recipe: SavedRecipe } | { ok: false; reason: string } {
    const name = cleanRecipeName(rawName)
    if (!name) return { ok: false, reason: 'Give the recipe a name.' }
    const s = load(projectId)
    if (!s.blocks.length) return { ok: false, reason: 'Pin some blocks first.' }
    const list = savedList()
    // The same name again: that recipe is replaced (one recipe per name).
    const old = list.findIndex((r) => r.name.toLowerCase() === name.toLowerCase())
    const recipe: SavedRecipe = { id: old >= 0 ? list[old].id : deps.newId(), name, blocks: s.blocks.map((b) => b.block), savedAt: deps.now() }
    if (old >= 0) list.splice(old, 1)
    list.unshift(recipe)
    if (list.length > MAX_SAVED) list.length = MAX_SAVED
    keepSaved()
    s.name = name
    s.savedAt = recipe.savedAt
    changed(projectId)
    return { ok: true, recipe }
  }
  // Pin all: a saved recipe's blocks join this chat's pins (duplicates ignored).
  function pinSaved(projectId: string, id: unknown): { ok: true; added: number } | { ok: false; reason: string } {
    const r = savedList().find((x) => x.id === id)
    if (!r) return { ok: false, reason: 'That recipe isn’t saved on this PC any more.' }
    const s = load(projectId)
    const have = new Set(s.blocks.map((b) => b.block))
    const now = deps.now()
    const add = r.blocks.filter((b) => !have.has(b)).map((block, i) => ({ block, name: '', kind: '', category: '', at: now + i / 1000 }))
    s.blocks.push(...add)
    if (!s.name || add.length === s.blocks.length) {
      s.name = r.name
      s.savedAt = r.savedAt
    }
    changed(projectId)
    return { ok: true, added: add.length }
  }
  function deleteSaved(id: unknown): boolean {
    const list = savedList()
    const i = list.findIndex((x) => x.id === id)
    if (i < 0) return false
    list.splice(i, 1)
    keepSaved()
    for (const p of stores.keys()) deps.changed(p)
    return true
  }
  // The list (or a reminder) went to the orchestrator with a message.
  function markSent(projectId: string, sent: unknown): void {
    const s = load(projectId)
    s.sent = readSent(sent)
    save(projectId, false)
  }

  function view(projectId: string): RecipeView {
    const s = load(projectId)
    const blocks = blocksView(projectId)
    const root = deps.projectRoot(projectId)
    const file = root && fs.existsSync(path.join(root, ...RECIPE_FILE.split('/'))) ? RECIPE_FILE : null
    return { blocks, name: s.name, sent: s.sent, saved: savedList().map((r) => ({ ...r, blocks: [...r.blocks] })), file, lock: lockOf(projectId, blocks) }
  }

  return { pin, unpin, pinsForTab, clear, restore, saveRecipe, pinSaved, deleteSaved, markSent, view, writeProjectFile }
}

export type RecipePins = ReturnType<typeof createRecipePins>
