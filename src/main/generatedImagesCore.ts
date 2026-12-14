// Saving the pictures ChatGPT makes into the project (src/shared/generatedImages.ts says what and why). No
// Electron: tests/generatedImages.test.mjs runs it against real temp folders.
//
//   saveGeneratedImage(o)          copy one Codex picture into <project>/generated-images/ (never moved: Codex keeps
//                                  its original), checked and written atomically; answers the project-relative path
//   snapshotCodexImages(dirs)      the PNGs in Codex's picture folders now (name -> size and time)
//   newCodexImages(before, dirs)   the ones that weren't there before (the `codex exec` path: it reports none)
//   codexImageDirs(home, cwd, id)  where Codex writes them: <CODEX_HOME>/generated_images[/<thread id>] and
//                                  <cwd>/generated_images (when it had no save root)
//   createImageCapture(o)          one run's capture: from app-server items and from the folder diff, each picture once
//
// Safety: the source must be a plain .png file (no link, a real PNG, not too big); the target folder must be a real
// folder inside the project (no link or junction leading out); the name is ours (date, time, a few words), never one
// the model gave; it is written to a temp name first and then put in place without replacing anything.

import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { GENERATED_IMAGES_DIR, generatedImageFileName, imageFailureText, isGeneratedImagePath, parseImageGenerationItem, type GeneratedImage, type ImageGenerationInfo } from '../shared/generatedImages'
import type { ChatItem } from '../shared/types'

export const MAX_GENERATED_IMAGE_BYTES = 40 * 1024 * 1024
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const MAX_NAME_TRIES = 200

export type SaveResult = { ok: true; image: GeneratedImage; full: string } | { ok: false; why: string }

const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, '')
const sameOrInside = (base: string, p: string): boolean => {
  const rel = path.relative(norm(base), norm(p))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * The picture's bytes, when it is a plain PNG file we may copy (no link, a real file, PNG bytes, within the size cap),
 * else why not. The bytes checked are the bytes written: nothing can swap the file in between.
 */
export function readSourcePng(source: string): { bytes: Buffer } | { why: string } {
  if (typeof source !== 'string' || !source || !path.isAbsolute(source)) return { why: 'The picture’s path wasn’t a full path.' }
  if (/[\x00-\x1f]/.test(source) || /^\\\\/.test(source)) return { why: 'The picture’s path wasn’t a plain local path.' } // eslint-disable-line no-control-regex
  if (path.extname(source).toLowerCase() !== '.png') return { why: 'The picture wasn’t a PNG file.' }
  let st: fs.Stats
  try {
    st = fs.lstatSync(source)
  } catch {
    return { why: 'The picture’s file wasn’t found.' }
  }
  if (st.isSymbolicLink()) return { why: 'The picture’s file was a link, so it wasn’t copied.' }
  if (!st.isFile()) return { why: 'The picture’s path wasn’t a file.' }
  if (st.size === 0 || st.size > MAX_GENERATED_IMAGE_BYTES) return { why: 'The picture’s file was empty or too big.' }
  let bytes: Buffer
  try {
    bytes = fs.readFileSync(source)
  } catch {
    return { why: 'The picture’s file couldn’t be read.' }
  }
  if (bytes.length === 0 || bytes.length > MAX_GENERATED_IMAGE_BYTES) return { why: 'The picture’s file was empty or too big.' }
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return { why: 'The picture’s file wasn’t a real PNG.' }
  return { bytes }
}

/** <project>/generated-images, made if missing; null when it isn't a real folder inside the project. */
export function generatedImagesFolder(projectPath: string): string | null {
  if (!projectPath || !path.isAbsolute(projectPath)) return null
  let realProject: string
  try {
    realProject = fs.realpathSync(projectPath)
  } catch {
    return null
  }
  const dir = path.join(projectPath, GENERATED_IMAGES_DIR)
  try {
    const st = fs.lstatSync(dir)
    if (st.isSymbolicLink() || !st.isDirectory()) return null
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return null
    try {
      fs.mkdirSync(dir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return null
    }
  }
  try {
    const real = fs.realpathSync(dir)
    // A junction (Windows) reads as a folder to lstat on some versions: the real path decides.
    if (!sameOrInside(realProject, real) || norm(real) === norm(realProject)) return null
    if (fs.lstatSync(dir).isSymbolicLink()) return null
  } catch {
    return null
  }
  return dir
}

/** Put `tmp` in place as `target` without replacing anything: false when the name is taken. */
function placeNoReplace(tmp: string, target: string): boolean {
  try {
    fs.linkSync(tmp, target)
    fs.rmSync(tmp, { force: true })
    return true
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'EEXIST') return false
    // No hard links here (some drives): rename, after checking the name is free.
    if (fs.existsSync(target)) return false
    fs.renameSync(tmp, target)
    return true
  }
}

export interface SaveOptions {
  projectPath: string
  source: string // Codex's absolute file
  words?: string // a few words from the request, for the name
  prompt?: string
  now?: number
  // The folders a picture may come from (Codex's own picture folders); unset: any plain PNG file.
  allowedRoots?: readonly string[]
}

/** Is `source` (really, links resolved) inside one of `roots`? */
export function insideRoots(source: string, roots: readonly string[]): boolean {
  let real: string
  try {
    real = fs.realpathSync(source)
  } catch {
    return false
  }
  return roots.some((r) => {
    if (!r) return false
    let realRoot: string
    try {
      realRoot = fs.realpathSync(r)
    } catch {
      return false
    }
    return sameOrInside(realRoot, real) && norm(realRoot) !== norm(real) && sameOrInside(r, source)
  })
}

/** Copy one Codex picture into the project's generated-images/ (never moving it). */
export function saveGeneratedImage(o: SaveOptions): SaveResult {
  const read = readSourcePng(o.source)
  if ('why' in read) return { ok: false, why: read.why }
  if (o.allowedRoots && !insideRoots(o.source, o.allowedRoots)) return { ok: false, why: 'The picture wasn’t in Codex’s own picture folder, so it wasn’t copied.' }
  const dir = generatedImagesFolder(o.projectPath)
  if (!dir) return { ok: false, why: 'The project’s generated-images folder couldn’t be used (it is missing, a link, or outside the project).' }
  // Never copy a file onto itself (Codex wrote into the project's own folder of this name).
  if (sameOrInside(dir, o.source)) {
    const rel = `${GENERATED_IMAGES_DIR}/${path.basename(o.source)}`
    if (isGeneratedImagePath(rel)) return { ok: true, image: { path: rel, at: o.now ?? Date.now(), ...(o.prompt ? { prompt: o.prompt } : {}) }, full: path.join(dir, path.basename(o.source)) }
  }
  const at = o.now ?? Date.now()
  const tmp = path.join(dir, `.tmp-${randomBytes(6).toString('hex')}.png`)
  try {
    // A new temp file of our own ('wx': never an existing one), then put in place under its final name.
    fs.writeFileSync(tmp, read.bytes, { flag: 'wx' })
    for (let n = 1; n <= MAX_NAME_TRIES; n++) {
      const name = generatedImageFileName(o.words, new Date(at), n)
      const target = path.join(dir, name)
      if (path.dirname(target) !== dir) break
      if (placeNoReplace(tmp, target)) return { ok: true, image: { path: `${GENERATED_IMAGES_DIR}/${name}`, at, ...(o.prompt ? { prompt: o.prompt } : {}) }, full: target }
    }
    return { ok: false, why: 'No free name was found for the picture in generated-images.' }
  } catch {
    return { ok: false, why: 'The picture couldn’t be copied into the project.' }
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

// ---- Codex's picture folders (the `codex exec` path) ----

export type ImageSnapshot = Map<string, string> // full path -> "size:mtime"

export function codexImageDirs(codexHome: string | undefined, cwd: string | undefined, threadId?: string): string[] {
  const out: string[] = []
  const safeThread = threadId && /^[A-Za-z0-9_-]{1,200}$/.test(threadId) ? threadId : null
  if (codexHome) out.push(safeThread ? path.join(codexHome, 'generated_images', safeThread) : path.join(codexHome, 'generated_images'))
  if (cwd) out.push(path.join(cwd, 'generated_images'))
  return out
}

/** The PNGs under these folders (two levels: <dir>/<thread>/<call>.png and <dir>/<file>.png). Links are skipped. */
export function snapshotCodexImages(dirs: readonly string[]): ImageSnapshot {
  const out: ImageSnapshot = new Map()
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries.slice(0, 5000)) {
      const full = path.join(dir, e.name)
      if (e.isSymbolicLink()) continue
      if (e.isDirectory() && depth < 1) walk(full, depth + 1)
      else if (e.isFile() && e.name.toLowerCase().endsWith('.png')) {
        try {
          const st = fs.statSync(full)
          out.set(full, `${st.size}:${st.mtimeMs}`)
        } catch {
          // Gone in between.
        }
      }
    }
  }
  for (const d of dirs) walk(d, 0)
  return out
}

/** Files under `dirs` now that weren't in `before` (or changed), oldest first. */
export function newCodexImages(before: ImageSnapshot, dirs: readonly string[]): string[] {
  const now = snapshotCodexImages(dirs)
  const fresh = [...now].filter(([p, sig]) => before.get(p) !== sig).map(([p, sig]) => ({ p, t: Number(sig.split(':')[1]) || 0 }))
  return fresh.sort((a, b) => a.t - b.t).map((f) => f.p)
}

// ---- One run's capture ----

export interface CaptureOptions {
  projectPath: string
  codexHome?: string
  cwd?: string
  words?: string // the request or task, for names
  now?: () => number
  onSaved: (image: GeneratedImage, full: string) => void
  onFailed?: (info: ImageGenerationInfo | null, why: string) => void
}

export interface ImageCapture {
  /** An app-server item (or `codex exec`-shaped image_generation item): saved when it is a completed picture. */
  fromItem(item: unknown): GeneratedImage | null
  /** The folder diff since this capture began (the `codex exec` path): every new picture of that thread saved. */
  scan(threadId?: string): GeneratedImage[]
  readonly saved: readonly GeneratedImage[]
}

export function createImageCapture(o: CaptureOptions): ImageCapture {
  const now = o.now ?? Date.now
  // Before the run: everything already there (the thread id isn't known yet, so the whole folder).
  const before = snapshotCodexImages(codexImageDirs(o.codexHome, o.cwd))
  const done = new Set<string>() // sources copied (or refused) once
  const items = new Set<string>()
  const saved: GeneratedImage[] = []
  const save = (source: string, prompt?: string): GeneratedImage | null => {
    const key = norm(source).toLowerCase()
    if (done.has(key)) return null
    done.add(key)
    const r = saveGeneratedImage({ projectPath: o.projectPath, source, words: prompt ?? o.words, ...(prompt ? { prompt } : {}), now: now(), allowedRoots: codexImageDirs(o.codexHome, o.cwd) })
    if (!r.ok) {
      o.onFailed?.(null, r.why)
      return null
    }
    saved.push(r.image)
    o.onSaved(r.image, r.full)
    return r.image
  }
  return {
    fromItem(item) {
      const info = parseImageGenerationItem(item)
      if (!info || info.status === 'inProgress') return null
      if (items.has(info.id)) return null
      items.add(info.id)
      if (info.status === 'failed' || !info.savedPath) {
        o.onFailed?.(info, info.failure ? 'usage' : info.fileOnly ? 'file-only' : 'failed')
        return null
      }
      return save(info.savedPath, info.revisedPrompt)
    },
    scan(threadId) {
      const dirs = codexImageDirs(o.codexHome, o.cwd, threadId)
      // Without a thread id only the cwd folder: another run on the same account writes into the home folder too.
      const mine = threadId ? dirs : dirs.slice(o.codexHome ? 1 : 0)
      return newCodexImages(before, mine)
        .map((f) => save(f))
        .filter((x): x is GeneratedImage => !!x)
    },
    get saved() {
      return saved
    }
  }
}

// ---- The OpenAI chat (codex app-server) ----

/** What the chat shows for a finished `imageGeneration` item: the saved picture, or a plain notice why there is none. */
export function chatItemForImage(o: { projectPath: string; codexHome?: string; cwd?: string; item: unknown; now?: number }): ChatItem | null {
  const info = parseImageGenerationItem(o.item)
  if (!info || info.status === 'inProgress') return null
  const id = `codex-image-${info.id}`
  const now = o.now ?? Date.now()
  if (info.status === 'failed' || !info.savedPath) return { kind: 'notice', id, text: imageFailureText(info, now), tone: 'error' }
  const r = saveGeneratedImage({ projectPath: o.projectPath, source: info.savedPath, words: info.revisedPrompt, ...(info.revisedPrompt ? { prompt: info.revisedPrompt } : {}), now, allowedRoots: codexImageDirs(o.codexHome, o.cwd ?? o.projectPath) })
  if (!r.ok) return { kind: 'notice', id, text: `ChatGPT made a picture, but it couldn’t be saved in the project: ${r.why}`, tone: 'error' }
  return { kind: 'generated-image', id, path: r.image.path, ...(r.image.prompt ? { prompt: r.image.prompt } : {}) }
}
