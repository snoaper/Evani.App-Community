// Loading a picture or video the thread view shows (src/shared/threadMedia.ts): every check is done
// here, in the main process, whatever path the window asks for. Read-only: nothing is opened, run
// or written. Allowed, and nothing else:
//
//   - a file inside the project folder: by the same rules as a picture in the chat
//     (localArtifactsCore.ts: a plain path, no "..", no links leading out, never the API keys folder
//     or Evani.App's private data);
//   - Claude Code's own pictures for this project (<temp>/claude/<project folder name>/<session>/images/<file>),
//     where pasted and captured screenshots go;
//   - the pictures you attached to a message (Evani.App's message-pictures folder);
//   - a helper's own pictures (resolveHelperPicture, below): ones its own transcript names, from wherever it saved
//     them (its work folder beside the project), or the copy kept with the conversation once they are gone.
//
// Outside the project only PNG, JPEG and WebP pictures, read in full up to MAX_INLINE_PICTURE_BYTES and
// checked to be what their name says (max 4096 px a side, no animation). Videos and sound only from the project
// (played over Evani.App's own asset address). A file that's gone says so; one that isn't allowed
// says it can't be shown, and never whether it exists.
//
// No Electron here, so tests/threadMedia.test.mjs runs it against real folders.

import fs from 'node:fs'
import path from 'node:path'
import { inspectStaticRaster } from '../shared/cloudImages'
import { localArtifactPath } from '../shared/localArtifactUrl'
import { resolveLocalArtifact, type LocalArtifactDeps } from './localArtifactsCore'
import { planFile } from './artifactsCore'
import { hasPlaceholder, type ThreadMediaResult } from '../shared/threadMedia'
import { INLINE_AUDIO_EXTENSIONS } from '../shared/fileKinds'
import { inside } from './projectFilesCore'
import { capturePicture, everKept, findCapture, findKept, isCapturable, keepOne, noteCaptureShown, noteShown } from './keptPicturesCore'

// The biggest picture loaded into the thread view (a thumbnail and its enlarged view share it).
export const MAX_INLINE_PICTURE_BYTES = 8 * 1024 * 1024

const RASTER: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }

export type { ThreadMediaResult }

// A folder outside the project the thread view may show pictures from. `shape`: what the rest of the
// path below it must look like (e.g. "<session>/images/<file>").
export interface MediaRoot {
  dir: string
  shape?: RegExp
}

export interface ThreadMediaDeps extends LocalArtifactDeps {
  roots: readonly MediaRoot[]
}

// Claude Code's pictures for a project: <temp>/claude/<project folder as a name>/<session id>/images/<file>.
export function claudeImagesRoot(tempDir: string, slug: string): MediaRoot {
  return { dir: path.join(tempDir, 'claude', slug), shape: /^[A-Za-z0-9_-]{1,80}\/images\/[^/]+$/ }
}

async function realOf(p: string): Promise<string | null> {
  return fs.promises.realpath(p).catch(() => null)
}

export async function resolveThreadMedia(project: { id: string; path: string }, given: unknown, deps: ThreadMediaDeps): Promise<ThreadMediaResult> {
  const named = typeof given === 'string' ? given.replace(/\\/g, '/').split('/').pop() || 'file' : 'file'
  const name = named.slice(0, 120)
  const unavailable: ThreadMediaResult = { action: 'unavailable', name }
  // A plain local path to a picture or video: no control characters, "..", device names, streams or network shares.
  const normalized = localArtifactPath(given)
  if (!normalized) return unavailable
  const ext = path.extname(normalized).slice(1).toLowerCase()
  const video = ['mp4', 'webm', 'mov'].includes(ext)
  const audio = INLINE_AUDIO_EXTENSIONS.includes(ext)
  if (!video && !audio && !['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'].includes(ext)) return unavailable
  try {
    if (deps.currentProjectPath() !== project.path) return unavailable
    const full = path.resolve(project.path, normalized)
    if (inside(path.resolve(project.path), full)) {
      if (video || audio) {
        if (deps.denied(full) || (await underKeys(full, deps))) return unavailable
        const plan = await planFile(project.path, normalized)
        if (!plan.ok) return (await gone(full)) ? { action: 'missing', name } : unavailable
        if (plan.kind !== (video ? 'video' : 'audio') || deps.denied(plan.full) || (await underKeys(plan.full, deps)) || deps.currentProjectPath() !== project.path) return unavailable
        return { action: video ? 'video' : 'audio', name: plan.name, src: deps.videoSrc(project.id, plan.rel) }
      }
      const r = await resolveLocalArtifact(project, normalized, 'image', { ...deps, maxImageBytes: Math.min(deps.maxImageBytes ?? MAX_INLINE_PICTURE_BYTES, MAX_INLINE_PICTURE_BYTES) })
      if (r.action === 'image') return { action: 'image', name: r.name, src: r.src }
      if (r.action === 'error' && r.missing) return { action: 'missing', name }
      return unavailable
    }
    // Outside the project: one of the picture folders, pictures only.
    const mime = RASTER[ext]
    if (!mime) return unavailable
    for (const root of deps.roots) {
      const base = path.resolve(root.dir)
      if (!inside(base, full)) continue
      const rel = path.relative(base, full).split(path.sep).join('/')
      if (root.shape && !root.shape.test(rel)) return unavailable
      if (deps.denied(full) || (await underKeys(full, deps))) return unavailable
      const realBase = await realOf(base)
      // The whole folder gone (its pictures were all cleared, or Claude Code removed the session): the
      // picture is gone, not "can't be shown here".
      if (!realBase) return (await gone(full)) ? { action: 'missing', name } : unavailable
      const real = await realOf(full)
      // Gone from an allowed folder (the folder itself is there): say so plainly.
      if (!real) return (await gone(full)) ? { action: 'missing', name } : unavailable
      // A link inside the folder that leads somewhere else is not the folder.
      if (!inside(realBase, real) || path.extname(real).slice(1).toLowerCase() !== ext || deps.denied(real) || (await underKeys(real, deps))) return unavailable
      const src = await pictureData(real, mime, deps.maxImageBytes)
      if (!src || deps.currentProjectPath() !== project.path) return unavailable
      return { action: 'image', name: path.basename(full), src }
    }
    return unavailable
  } catch {
    return unavailable
  }
}

// A PNG, JPEG or WebP read in full (up to the cap) and checked to be what its name says, as a data address. Null: too
// big, empty, not a file or not that kind of picture.
async function pictureData(file: string, mime: string, max?: number): Promise<string | null> {
  const handle = await fs.promises.open(file, 'r')
  try {
    const st = await handle.stat()
    const limit = Math.min(max ?? MAX_INLINE_PICTURE_BYTES, MAX_INLINE_PICTURE_BYTES)
    if (!st.isFile() || st.size > limit || st.size === 0) return null
    const bytes = Buffer.alloc(Math.min(st.size + 1, limit + 1))
    const read = await handle.read(bytes, 0, bytes.length, 0)
    if (read.bytesRead > limit) return null
    const data = bytes.subarray(0, read.bytesRead)
    inspectStaticRaster(data, mime)
    return `data:${mime};base64,${data.toString('base64')}`
  } catch {
    return null
  } finally {
    await handle.close()
  }
}

// ---- A helper's own pictures (owner, 2026-11-03: "as it takes a picture, it should put it in there") ----

export interface HelperPictureDeps extends ThreadMediaDeps {
  keptBase: string // <userData>/thread-pictures (keptPicturesCore.ts)
  workerId: string // the thread the picture is in (a new copy goes here)
  alsoIn?: readonly string[] // the other workers of its thread (a copy the background keeper made may be under one)
  // The transcript entry that names it: that entry's own capture (keptPicturesCore.ts capturePicture) is shown first, so
  // a later file with the same name never changes or breaks it. Absent: by path only, as before.
  entryId?: string
  // The picture inside that entry's own tool result (a Read of the file), exactly as the helper saw it: captured from
  // there when the entry has one.
  inlineBytes?: () => Promise<Buffer | null>
}

// A picture this helper's own transcript names (the caller checked that: transcript.ts entryMediaOwner) that the
// folders above don't cover. Helpers work in their own copy of the project beside it, and their test folders are
// cleared after a day, so: the entry's own capture once it has one; else from wherever the helper saved it while it's
// there (never the API keys folder or Evani.App's private data), captured as it's shown; else the copy kept by its
// path (older threads). PNG, JPEG and WebP only, within the same caps. One that can't be shown says "no longer
// available" only when Evani.App once had a copy of it; otherwise it "wasn't captured" (a name with a blank still in
// it, or one that was never there).
export async function resolveHelperPicture(project: { id: string; path: string }, given: unknown, deps: HelperPictureDeps): Promise<ThreadMediaResult> {
  const original = typeof given === 'string' ? given : ''
  const name = (original.replace(/\\/g, '/').split('/').pop() || 'file').slice(0, 120)
  const unavailable: ThreadMediaResult = { action: 'unavailable', name }
  const uncaptured: ThreadMediaResult = { action: 'uncaptured', name }
  if (hasPlaceholder(original)) return uncaptured
  const normalized = localArtifactPath(given)
  const mime = normalized ? RASTER[path.extname(normalized).slice(1).toLowerCase()] : undefined
  if (!normalized || !mime || !path.isAbsolute(normalized)) return unavailable
  const workers = [deps.workerId, ...(deps.alsoIn ?? []).filter((w) => w !== deps.workerId)].slice(0, 20)
  const here = () => deps.currentProjectPath() === project.path
  try {
    if (!here()) return unavailable
    // 1. This entry's own capture.
    if (deps.entryId) {
      const cap = findCapture(deps.keptBase, project.id, deps.workerId, deps.entryId, original)
      const src = cap?.file ? await pictureData(cap.file, mime, deps.maxImageBytes) : null
      if (src && here()) {
        await noteCaptureShown(deps.keptBase, project.id, deps.workerId, deps.entryId, original).catch(() => undefined)
        return { action: 'image', name, src }
      }
    }
    // 2. The file itself, while it is there: captured for this entry now (from the entry's own picture when it has one).
    const full = path.resolve(normalized)
    if (deps.denied(full) || (await underKeys(full, deps))) return unavailable
    const real = await realOf(full)
    const allowed = !!real && RASTER[path.extname(real).slice(1).toLowerCase()] === mime && !deps.denied(real) && !(await underKeys(real, deps))
    if (deps.entryId && (allowed || deps.inlineBytes)) {
      const bytes = deps.inlineBytes ? await deps.inlineBytes().catch(() => null) : null
      if (bytes || allowed) {
        await capturePicture(deps.keptBase, project.id, deps.workerId, { entry: deps.entryId, original, ...(bytes ? { bytes } : { full: real! }) }).catch(() => undefined)
        const cap = findCapture(deps.keptBase, project.id, deps.workerId, deps.entryId, original)
        const src = cap?.file ? await pictureData(cap.file, mime, deps.maxImageBytes) : null
        if (src && here()) return { action: 'image', name, src }
      }
    }
    if (allowed) {
      if (!deps.entryId) await keepOne(deps.keptBase, project.id, deps.workerId, { original, full: real!, keysFolders: deps.keysFolders }, true).catch(() => undefined)
      const src = await pictureData(real!, mime, deps.maxImageBytes)
      if (src && here()) return { action: 'image', name, src }
    }
    // 3. The copy kept by its path (threads from before captures, and chips).
    for (const worker of workers) {
      const kept = findKept(deps.keptBase, project.id, worker, original)
      if (!kept) continue
      const src = await pictureData(kept, mime, deps.maxImageBytes)
      if (src && here()) {
        await noteShown(deps.keptBase, project.id, worker, original).catch(() => undefined)
        return { action: 'image', name, src }
      }
    }
    if (real) return unavailable
    return everKept(deps.keptBase, project.id, workers, original) ? { action: 'missing', name } : uncaptured
  } catch {
    return unavailable
  }
}

// A helper's thread asks for something that can't be shown, and the plain lookup says it is gone: "no longer available"
// only when Evani.App once kept a copy of it in that thread (REPO-17); otherwise it "wasn't captured" (a name printed
// relative to some other folder, or a file that was gone before Evani.App saw it, was never Evani.App's to lose).
export function goneOnlyIfKept(r: ThreadMediaResult, keptBase: string, projectId: string, workers: readonly string[], given: unknown): ThreadMediaResult {
  if (r.action !== 'missing' || typeof given !== 'string' || !workers.length) return r
  return everKept(keptBase, projectId, workers.slice(0, 20), given) ? r : { action: 'uncaptured', name: r.name }
}

// ---- Capturing a helper's pictures as they appear (the background keeper: artifactsControl.ts) ----

export interface CaptureDeps extends Pick<ThreadMediaDeps, 'keysFolders' | 'denied'> {
  keptBase: string
  projectId: string
  workerId: string
}

// One entry's picture, captured once: from the picture inside the entry's own tool result when there is one, else the
// file while it is there and allowed (never the API keys folder or Evani.App's private data). Never touches the file.
export async function captureEntryPicture(
  one: { entry: string; path: string; inlineBytes?: () => Promise<Buffer | null> },
  deps: CaptureDeps
): Promise<'captured' | 'kept' | 'skipped'> {
  if (hasPlaceholder(one.path) || !isCapturable(one.path)) return 'skipped'
  if (findCapture(deps.keptBase, deps.projectId, deps.workerId, one.entry, one.path)?.record.sha) return 'kept'
  const bytes = one.inlineBytes ? await one.inlineBytes().catch(() => null) : null
  let full: string | undefined
  if (!bytes) {
    const normalized = localArtifactPath(one.path)
    if (!normalized || !path.isAbsolute(normalized)) return 'skipped'
    const named = path.resolve(normalized)
    if (deps.denied(named) || (await underKeys(named, deps))) return 'skipped'
    const real = await realOf(named)
    if (!real || !isCapturable(real) || deps.denied(real) || (await underKeys(real, deps))) return 'skipped'
    full = real
  }
  const r = await capturePicture(deps.keptBase, deps.projectId, deps.workerId, { entry: one.entry, original: one.path, ...(bytes ? { bytes } : { full }) })
  return r === 'captured' ? 'captured' : r === 'kept' ? 'kept' : 'skipped'
}

async function underKeys(full: string, deps: Pick<ThreadMediaDeps, 'keysFolders'>): Promise<boolean> {
  for (const folder of deps.keysFolders) {
    if (!folder) continue
    const real = (await realOf(folder)) ?? folder
    if (inside(folder, full, true) || inside(real, full, true)) return true
  }
  return false
}

const gone = async (full: string): Promise<boolean> => {
  try {
    await fs.promises.lstat(full)
    return false
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT'
  }
}
