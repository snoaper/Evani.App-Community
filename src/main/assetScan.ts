// Finding a project's 3D and visual assets for the Viewer tab: a walk of the
// folder that skips node_modules, .git and anything .gitignored (each
// .gitignore is read once, as the walk reaches its folder) and the throwaway
// folders the Viewer never lists (scratch tmp folders and browser profiles, see
// viewerSkipsDir in shared/viewer.ts), plus a cheap look at each glTF's header
// for its node, mesh and animation counts.
// No Electron here, so the tests run it in Node.

import fs from 'node:fs'
import path from 'node:path'
import ignore, { type Ignore } from 'ignore'
import { assetKind, BROWSER_PROFILE_MARKER, extOf, viewerSkipsDir, type AssetKind, type GltfMeta } from '../shared/viewer'

const ALWAYS_SKIPPED = new Set(['node_modules', '.git'])
const READDIR_CONCURRENCY = 16
export const MAX_ASSETS = 60_000

export interface FoundAsset {
  path: string // relative, forward slashes
  kind: AssetKind
  ext: string
}

interface Rules {
  base: string // the folder the .gitignore is in ('' for the root)
  rules: Ignore
}

function readIgnore(file: string): Ignore | null {
  try {
    return ignore().add(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function ignored(chain: Rules[], rel: string, isDir: boolean): boolean {
  for (const { base, rules } of chain) {
    const sub = base ? rel.slice(base.length + 1) : rel
    if (sub && rules.ignores(isDir ? sub + '/' : sub)) return true
  }
  return false
}

// Every asset file in the project (up to `limit`), in no particular order, and the browser
// profile folders it left out (`skipped`).
export async function findAssets(root: string, limit = MAX_ASSETS): Promise<{ assets: FoundAsset[]; truncated: boolean; skipped: string[] }> {
  const assets: FoundAsset[] = []
  const skipped: string[] = []
  let truncated = false
  const rootRules = readIgnore(path.join(root, '.gitignore'))
  const queue: { rel: string; chain: Rules[] }[] = [{ rel: '', chain: rootRules ? [{ base: '', rules: rootRules }] : [] }]

  const visit = async ({ rel, chain }: { rel: string; chain: Rules[] }) => {
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true })
    } catch {
      return // unreadable or gone
    }
    // A test browser's profile (its --user-data-dir): Chrome's own icons and caches, never assets.
    if (rel && entries.some((e) => e.name === BROWSER_PROFILE_MARKER && e.isFile())) {
      skipped.push(rel)
      return
    }
    // A .gitignore further down adds its rules for everything below it.
    let own = chain
    if (rel && entries.some((e) => e.name === '.gitignore' && e.isFile())) {
      const rules = readIgnore(path.join(root, rel, '.gitignore'))
      if (rules) own = [...chain, { base: rel, rules }]
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        // Symlinked folders are never followed (they could lead outside the project).
        if (ALWAYS_SKIPPED.has(entry.name) || viewerSkipsDir(childRel) || ignored(own, childRel, true)) continue
        queue.push({ rel: childRel, chain: own })
      } else if (entry.isFile()) {
        const kind = assetKind(entry.name)
        if (!kind || ignored(own, childRel, false)) continue
        if (assets.length >= limit) {
          truncated = true
          return
        }
        assets.push({ path: childRel, kind, ext: extOf(entry.name) })
      }
    }
  }

  // Breadth first, a few folders at a time.
  const running = new Set<Promise<void>>()
  while ((queue.length || running.size) && !truncated) {
    while (queue.length && running.size < READDIR_CONCURRENCY) {
      const job = visit(queue.shift()!).finally(() => running.delete(job))
      running.add(job)
    }
    if (running.size) await Promise.race(running)
  }
  await Promise.all(running)
  return { assets, truncated, skipped: skipped.sort() }
}

// ---- glTF headers ----

const MAX_JSON = 32 * 1024 * 1024 // a glTF's JSON part, at most
const MAX_GLTF_FILE = 16 * 1024 * 1024 // .gltf files bigger than this have buffers inlined; skip

function metaFromJson(json: any): GltfMeta {
  const count = (v: unknown) => (Array.isArray(v) ? v.length : 0)
  const names = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  const joints = new Set<unknown>()
  for (const skin of Array.isArray(json?.skins) ? json.skins : []) for (const j of Array.isArray(skin?.joints) ? skin.joints : []) joints.add(j)
  return {
    nodes: count(json?.nodes),
    joints: joints.size,
    meshes: count(json?.meshes),
    materials: count(json?.materials),
    textures: count(json?.textures),
    animations: count(json?.animations),
    skins: count(json?.skins),
    extensions: names(json?.extensionsUsed),
    required: names(json?.extensionsRequired)
  }
}

// Reads only the JSON part: the header and first chunk of a .glb, or a small .gltf.
export async function readGltfMeta(full: string, ext: string, size: number): Promise<GltfMeta | undefined> {
  try {
    if (ext === 'gltf') {
      if (size > MAX_GLTF_FILE) return undefined
      return metaFromJson(JSON.parse(await fs.promises.readFile(full, 'utf8')))
    }
    if (ext !== 'glb' || size < 20) return undefined
    const file = await fs.promises.open(full, 'r')
    try {
      const head = Buffer.alloc(20)
      await file.read(head, 0, 20, 0)
      // "glTF", version 2, then the first chunk: length and type "JSON".
      if (head.readUInt32LE(0) !== 0x46546c67 || head.readUInt32LE(16) !== 0x4e4f534a) return undefined
      const length = head.readUInt32LE(12)
      if (length > MAX_JSON || length > size - 20) return undefined
      const json = Buffer.alloc(length)
      await file.read(json, 0, length, 20)
      return metaFromJson(JSON.parse(json.toString('utf8')))
    } finally {
      await file.close()
    }
  } catch {
    return undefined
  }
}
