// Evani.commons: one shared library, its own improvement board per project (the owner's card choice, 2026-11-06:
// "Shared library, own board per project").
//
// The built-in Evani.commons tab is on the tab bar in every project. Its library calls (evani.commons.*: the official
// catalogue, community items, the Share card, downloads) are the same everywhere and never touch this file. Its
// storage (the board: columns, rounds, reviews sent back, settings; and "loop": the helpers it tracks) is per project.
// What belongs to an asset is global instead (commonsGlobalCore.ts, 2026-11-07): the references ("refs.*" keys) and their
// pictures live in one store for every project, and each board's scored rounds and reviews are copied there. The boards:
//
//   - The board that existed before this change lives in custom-tabs-data/evani-commons/storage.json. It stays where
//     it is, untouched, and belongs to one project only: the one its own "loop" record names (the tab writes the
//     project's name there), else the project the installed Evani.commons tab's record names, else the project whose
//     folder holds its reference pictures. That project (Evani.Dev on the owner's PC) is recorded once by id in
//     board-owner.json, so a later rename keeps it. Nothing is moved or copied away from it.
//   - Every other project gets its own file, custom-tabs-data/evani-commons/projects/<project id>/storage.json, which
//     starts empty: a project opening the tab for the first time starts with an empty board.
//   - The Evani.commons import (commonsImportCore.ts) writes into the shared file, so it runs only for the project
//     that owns it, and only when Evani.commons's own record also belongs to that project.
//
// Helpers were already the tab's per project on the host (tabAbilitiesCore.ts: every agent record carries its
// projectId, and list, status, send and stop only see this project's); with its own "loop" record each project's
// tab starts, wakes, stops and reads its own. Electron-free; tests: tests/commonsPerProject.test.mjs.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { atomicRenameSync } from './atomicRenameCore'

export const BOARD_OWNER_FILE = 'board-owner.json'
export const PROJECT_BOARDS_DIR = 'projects'
const STORAGE_FILE = 'storage.json'
const RECHECK_MS = 30_000 // a project with no board yet and no owner on record: look again at most this often
const MAX_PICTURE_LOOKS = 24

export interface BoardProject {
  id: string
  name: string
  path: string
}

export interface BoardOwnerRecord {
  v: 1
  projectId: string
  name: string
  at: number
  by: 'loop' | 'asset-studio' | 'pictures'
}

type Obj = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

function readJson(file: string): Obj | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'))
    return isObj(v) ? v : null
  } catch {
    return null
  }
}

// A folder name for a project id: the id itself when it is plain, else a hash of it (never a path).
export function projectBoardFolder(projectId: string): string {
  const id = String(projectId ?? '')
  return /^[A-Za-z0-9_-]{1,80}$/.test(id) ? id : `p-${crypto.createHash('sha256').update(id).digest('hex').slice(0, 24)}`
}

// The name the tab knows the project by (evani.env: its folder's name, else its name in Evani.App).
export const tabProjectName = (project: { name: string; path: string }): string => folderName(project) || project.name
const folderName = (project: { path: string }): string => (project.path ? path.basename(project.path) : '') // as evani/env says it
const sameName = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string' && a.trim() !== '' && a.trim().toLowerCase() === b.trim().toLowerCase()
const loopProject = (store: Obj | null): string => (store && isObj(store.loop) && typeof store.loop.project === 'string' ? store.loop.project : '')

// The reference pictures a store names (refs.<look> records and their backups): project-relative paths.
function picturePaths(store: Obj | null): string[] {
  const out: string[] = []
  if (!store) return out
  for (const key of Object.keys(store)) {
    if (!key.startsWith('refs.')) continue
    const r = store[key]
    if (!isObj(r)) continue
    for (const e of Object.values(isObj(r.items) ? r.items : {})) if (isObj(e) && typeof e.path === 'string') out.push(e.path)
    for (const l of Object.values(isObj(r.backups) ? r.backups : {})) for (const e of Array.isArray(l) ? l : []) if (isObj(e) && typeof e.path === 'string') out.push(e.path)
    if (out.length >= MAX_PICTURE_LOOKS) break
  }
  return out.slice(0, MAX_PICTURE_LOOKS)
}

// Does this project's folder hold one of the pictures? Only plain relative paths inside the folder count.
function holdsPictures(project: BoardProject, store: Obj | null): boolean {
  if (!project.path) return false
  const root = path.resolve(project.path)
  for (const p of picturePaths(store)) {
    if (!p || path.isAbsolute(p) || /^[a-z]:/i.test(p)) continue
    const full = path.resolve(root, p)
    if (full !== root && !full.startsWith(root + path.sep)) continue
    try {
      if (fs.statSync(full).isFile()) return true
    } catch {
      /* not here */
    }
  }
  return false
}

// Whose is a store: the project its loop record names, else the one whose folder holds its pictures. '' = can't tell.
function belongsTo(project: BoardProject, store: Obj | null): 'loop' | 'pictures' | false | null {
  if (!store) return null
  const named = loopProject(store)
  if (named) return sameName(named, project.name) || sameName(named, folderName(project)) ? 'loop' : false
  if (picturePaths(store).length) return holdsPictures(project, store) ? 'pictures' : false
  return null
}

// The tab's "loop" record names the project whose helpers it tracks (by the name evani.env gives it: tabProjectName), and
// the tab leaves helpers alone when that name isn't this project's (its "belong to the project …" bar). With a board per
// project the record read here is always this project's own, so a project renamed or moved since keeps its helpers: the
// record is read with this project's current name.
export function ownLoop(key: string, value: unknown, projectName: string): unknown {
  if (key !== 'loop' || !isObj(value) || typeof value.project !== 'string' || !projectName || value.project === projectName) return value
  return { ...value, project: projectName }
}

// A board too big for one value is stored in parts, "state.p.<ver>.<i>", with "state" as the pointer { v: 1, parts, ver }; the
// tab clears the parts of the board it replaced. On 2026-11-07 the host refused those clears (the wipe guard took a null for a
// wipe), so 29 replaced boards of about 560 KB each stayed behind and filled the board's file to within 0.5 MB of its cap. The
// parts no pointer names, of a board started more than STALE_PART_MS ago (a save's parts are written seconds before its pointer;
// <ver> starts with the save's time in base 36), are leftovers: these are their keys. Parts of the pointer's board, of a save
// still being written and of a <ver> that doesn't start with a time are never named.
export const STALE_PART_MS = 15 * 60_000
const PART_KEY_RE = /^state\.p\.([0-9a-z]+)\.\d+$/
export function staleBoardParts(store: Obj, now: number): string[] {
  const ptr = store.state
  const current = isObj(ptr) && typeof ptr.ver === 'string' ? ptr.ver : null
  const out: string[] = []
  for (const key of Object.keys(store)) {
    const m = PART_KEY_RE.exec(key)
    if (!m || m[1] === current || m[1].length < 8) continue
    const started = parseInt(m[1].slice(0, 8), 36)
    if (Number.isFinite(started) && started > 0 && now - started > STALE_PART_MS) out.push(key)
  }
  return out
}

export interface CommonsBoardsDeps {
  dir: string // custom-tabs-data/evani-commons
  assetStudioFile: string // custom-tabs/asset-studio/data/storage.json (read only)
  now(): number
  log?(line: string): void
}

export function createCommonsBoards(d: CommonsBoardsDeps) {
  const sharedFile = path.join(d.dir, STORAGE_FILE)
  const ownerFile = path.join(d.dir, BOARD_OWNER_FILE)
  const ownFile = (projectId: string) => path.join(d.dir, PROJECT_BOARDS_DIR, projectBoardFolder(projectId), STORAGE_FILE)
  let owner: BoardOwnerRecord | null = null
  const looked = new Map<string, number>() // project id -> when it was last found not to own the shared board

  const recorded = (): BoardOwnerRecord | null => {
    if (owner) return owner
    const r = readJson(ownerFile)
    if (r && r.v === 1 && typeof r.projectId === 'string' && r.projectId) owner = r as BoardOwnerRecord
    return owner
  }

  function claim(project: BoardProject, by: BoardOwnerRecord['by']): void {
    const rec: BoardOwnerRecord = { v: 1, projectId: project.id, name: project.name, at: d.now(), by }
    try {
      fs.mkdirSync(d.dir, { recursive: true })
      const tmp = `${ownerFile}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(rec))
      atomicRenameSync(tmp, ownerFile)
      d.log?.(`[commons] the board saved before per-project boards belongs to "${project.name}" (${by})`)
    } catch (e) {
      d.log?.(`[commons] couldn't record whose the shared board is: ${(e as Error)?.message ?? e}`)
    }
    owner = rec
  }

  // Is the board saved before per-project boards (and the Evani.commons import) this project's?
  function ownsShared(project: BoardProject): boolean {
    const rec = recorded()
    if (rec) return rec.projectId === project.id
    if (fs.existsSync(ownFile(project.id))) return false // it already has its own board: it keeps it
    const last = looked.get(project.id)
    if (last !== undefined && d.now() - last < RECHECK_MS) return false
    const shared = readJson(sharedFile)
    const studio = readJson(d.assetStudioFile)
    // The shared board's own record first; with none, Evani.commons's (the import put its board there).
    const how = belongsTo(project, shared) ?? belongsTo(project, studio)
    if (how) {
      claim(project, how === 'loop' && !loopProject(shared) ? 'asset-studio' : how)
      return true
    }
    looked.set(project.id, d.now())
    return false
  }

  return {
    sharedFile,
    ownerFile,
    ownFile,
    ownsShared,
    // The storage file of the tab in this project.
    storageFile(project: BoardProject): string {
      return ownsShared(project) ? sharedFile : ownFile(project.id)
    },
    // Evani.commons's board comes in only for the project that owns the shared board, when Evani.commons's own record
    // is that project's too (or names none).
    importsAssetStudio(project: BoardProject): boolean {
      if (!ownsShared(project)) return false
      const studio = readJson(d.assetStudioFile)
      return belongsTo(project, studio) !== false
    }
  }
}
