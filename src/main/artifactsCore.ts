// "Open" on things an agent made (src/shared/artifacts.ts): the checks that run in
// the main process when you click, before anything is opened. What an agent
// writes down (a path, an address) is never trusted, and neither is the window:
//
//   - a file must be a real, regular file (symlinks and junctions are followed), by a
//     plain path (no drive tricks, device names, streams or .git). Evani.App's own
//     viewer, reader and video player only take files inside the project folder
//     (planFile); the desktop window's Open takes others too, by planOpen's rule below;
//   - an address must be http(s) on localhost / 127.0.0.1;
//   - the computer's own app only gets harmless document, picture, sound and video
//     types. Anything that runs (exe, bat, ps1, js, lnk, ...) is never handed over.
//
// No Electron here, so tests/artifacts.test.mjs runs it against real folders.

import fs from 'node:fs'
import path from 'node:path'
import { ARTIFACT_MESSAGES, artifactsFromTool, extOfPath, localUrlOf, type Artifact, type ArtifactOpenResult, type ToolLike } from '../shared/artifacts'
import { PICTURE_CLEARED_TEXT, isPictureFile, missingPictureMessage } from '../shared/clearedPicture'
import { INLINE_AUDIO_EXTENSIONS, INLINE_IMAGE_EXTENSIONS, INLINE_VIDEO_EXTENSIONS, MARKDOWN_EXTENSIONS, NEVER_OPEN_EXTENSIONS, PAGE_EXTENSIONS } from '../shared/fileKinds'
import { GuardError, checkPlainRel } from './assetGuard'
import { HtmlServeError } from './htmlServeCore'
import { fromGitBash, inside, realInside } from './projectFilesCore'

// What the computer's own app may be given: documents, pictures, sound and video.
// Nothing that can run, and nothing macro-enabled.
export const OS_OPEN_EXTENSIONS = new Set([
  'pdf', 'txt', 'md', 'csv', 'json', 'rtf',
  'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp',
  'mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'flac', 'aac',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'ico', 'tif', 'tiff',
  'mp4', 'webm', 'mov', 'mkv', 'avi', 'm4v', 'wmv'
])

// Named so a later edit to the list above can't quietly let one through (shared with the
// ready card's file list: src/shared/fileKinds.ts).
export { NEVER_OPEN_EXTENSIONS }

export const isSafeForSystem = (file: string): boolean => {
  const e = extOfPath(file)
  return !!e && OS_OPEN_EXTENSIONS.has(e) && !NEVER_OPEN_EXTENSIONS.has(e)
}

const MAX_IMAGE_BYTES = 25 * 1024 * 1024
export { MAX_IMAGE_BYTES }
// A .md file is read in the reader up to this much; a longer one shows its start.
export const MAX_MARKDOWN_BYTES = 1024 * 1024

export const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml'
}

export type FileKind = 'image' | 'video' | 'audio' | 'page' | 'markdown' | 'system'

// How a file is opened, by its name: pictures, videos and sound in Evani.App's viewer, web
// pages in the Browser tab, .md files in the reader, safe documents with the computer's app; null: not opened.
export function kindOfFile(file: string): FileKind | null {
  const e = extOfPath(file)
  if (NEVER_OPEN_EXTENSIONS.has(e)) return null
  if (INLINE_IMAGE_EXTENSIONS.includes(e)) return 'image'
  if (INLINE_VIDEO_EXTENSIONS.includes(e)) return 'video'
  if (INLINE_AUDIO_EXTENSIONS.includes(e)) return 'audio'
  if (PAGE_EXTENSIONS.includes(e)) return 'page'
  if (MARKDOWN_EXTENSIONS.includes(e)) return 'markdown'
  return isSafeForSystem(file) ? 'system' : null
}

export type FilePlan =
  | { ok: true; full: string; rel: string; name: string; kind: FileKind }
  | { ok: false; message: string }

const fail = (message: string): FilePlan => ({ ok: false, message })

// A path an agent wrote down, to the real file it means inside the project, and how to open it.
export async function planFile(root: string, given: unknown): Promise<FilePlan> {
  if (typeof given !== 'string' || !given.trim() || given.length > 500 || given.includes('\0')) return fail(ARTIFACT_MESSAGES.missing)
  const text = fromGitBash(given.trim())
  // Network paths and Windows device paths (\\server\share, \\.\, \\?\) are never the project.
  if (/^[\\/]{2}/.test(text)) return fail(ARTIFACT_MESSAGES.outside)
  const base = path.resolve(root)
  const full = path.resolve(base, text)
  if (!inside(base, full)) return fail(ARTIFACT_MESSAGES.outside)
  const rel = path.relative(base, full).split(path.sep).join('/')
  try {
    checkPlainRel(rel) // no "..", streams, device names, trailing dots, .git
  } catch (e) {
    return fail(e instanceof GuardError ? ARTIFACT_MESSAGES.notAllowed : ARTIFACT_MESSAGES.failed)
  }
  const kind = kindOfFile(rel)
  if (!kind) return fail(ARTIFACT_MESSAGES.notAllowed)
  const where = await realInside(base, full)
  if (!where.ok) return fail(where.why === 'missing' ? ARTIFACT_MESSAGES.missing : ARTIFACT_MESSAGES.outside)
  const { real, realBase } = where
  const realRel = path.relative(realBase, real).split(path.sep).join('/')
  try {
    checkPlainRel(realRel)
  } catch {
    return fail(ARTIFACT_MESSAGES.notAllowed)
  }
  // A link may be named like a picture and lead to something else: judge the real file too.
  if (kindOfFile(real) !== kind) return fail(ARTIFACT_MESSAGES.notAllowed)
  const st = await fs.promises.stat(real).catch(() => null)
  if (!st || !st.isFile()) return fail(ARTIFACT_MESSAGES.missing)
  return { ok: true, full: real, rel, name: path.basename(full), kind }
}

// ---- "Open" on Evani.App's own window: files anywhere on this computer ----
//
// Agents often make files outside the project folder (a sibling worktree, a temp folder, their
// own review folder). On the desktop window, Open opens them the normal way, by one rule:
//
//   - inside the project: as before (planFile): Evani.App's own viewer, reader or Browser tab;
//   - outside it: documents, pictures, sound and video with the computer's own app, web pages
//     served to the Browser tab;
//   - anything that could run (exe, bat, ps1, js, lnk, ...) or an unknown type, anywhere:
//     shown in File Explorer, never run;
//   - never from the API keys folder (src/shared/keyFolder.ts), never a network share;
//   - a file that's gone: the plain "isn't there any more".
//
// `anywhere: false` keeps planFile's project-only rule exactly (anything not from the desktop
// window's own click, e.g. a step started from the phone).

export type OpenPlan =
  | { how: 'project'; full: string; rel: string; name: string; kind: FileKind } // Evani.App shows it (planFile)
  | { how: 'page'; full: string; name: string } // a page outside the project: served to the Browser tab
  | { how: 'system'; full: string; name: string } // the computer's own app
  | { how: 'folder'; full: string; name: string } // shown in File Explorer, never run
  | { how: 'error'; message: string }

export interface OpenRules {
  anywhere: boolean // the desktop window's own click; false: the project folder only
  keysFolders: readonly string[] // the API keys folder(s): never opened from here
}

const err = (message: string): OpenPlan => ({ how: 'error', message })

async function underAny(file: string, folders: readonly string[]): Promise<boolean> {
  for (const f of folders) {
    if (!f) continue
    const named = path.resolve(f)
    const real = await fs.promises.realpath(named).catch(() => named)
    if (inside(named, file, true) || inside(real, file, true)) return true
  }
  return false
}

// The checks before the name means anything: no streams, device names, trailing dots or .git
// anywhere in it (the folders outside the project too).
function plainName(full: string): boolean {
  const { root } = path.parse(full)
  try {
    checkPlainRel(full.slice(root.length).split(path.sep).filter(Boolean).join('/'))
    return true
  } catch {
    return false
  }
}

export async function planOpen(root: string, given: unknown, rules: OpenRules): Promise<OpenPlan> {
  const strict = async (): Promise<OpenPlan> => {
    const p = await planFile(root, given)
    return p.ok ? { how: 'project', full: p.full, rel: p.rel, name: p.name, kind: p.kind } : err(p.message)
  }
  if (typeof given !== 'string' || !given.trim() || given.length > 1000 || given.includes('\0')) return err(ARTIFACT_MESSAGES.missing)
  const text = fromGitBash(given.trim())
  // Network paths and Windows device paths (\\server\share, \\.\, \\?\): never.
  if (/^[\\/]{2}/.test(text)) return err(rules.anywhere ? ARTIFACT_MESSAGES.network : ARTIFACT_MESSAGES.outside)
  const base = path.resolve(root)
  const full = path.resolve(base, text)
  if (await underAny(full, rules.keysFolders)) return err(ARTIFACT_MESSAGES.keys)
  if (!rules.anywhere) return strict()
  if (!plainName(full)) return err(ARTIFACT_MESSAGES.notAllowed)
  const real = await fs.promises.realpath(full).catch(() => null)
  const st = real ? await fs.promises.stat(real).catch(() => null) : null
  if (!real || !st || !st.isFile()) return err(ARTIFACT_MESSAGES.missing)
  if (await underAny(real, rules.keysFolders)) return err(ARTIFACT_MESSAGES.keys)
  if (!plainName(real)) return err(ARTIFACT_MESSAGES.notAllowed)
  const name = path.basename(full)
  // What it is: judged by its name and by where a link really leads. Anything that could run, an
  // unknown type, or a link named like one thing that leads to another: its folder, never run.
  const kind = kindOfFile(full)
  if (!kind || kindOfFile(real) !== kind) return { how: 'folder', full: real, name }
  const realBase = await fs.promises.realpath(base).catch(() => base)
  if (inside(base, full) && inside(realBase, real)) return strict()
  if (kind === 'page') {
    // A page is served from its own folder: never one that holds the keys folder.
    const served = path.dirname(real)
    for (const f of rules.keysFolders) {
      if (!f) continue
      const named = path.resolve(f)
      const realKeys = await fs.promises.realpath(named).catch(() => named)
      if (inside(served, named, true) || inside(served, realKeys, true)) return { how: 'folder', full: real, name }
    }
    return { how: 'page', full: real, name }
  }
  return isSafeForSystem(real) ? { how: 'system', full: real, name } : { how: 'folder', full: real, name }
}

// ---- Is it there? (the chip strip shows a main-chat file only once it is: src/shared/chipVisibility.ts) ----
//
// Read only: the same placing as a click (planOpen), nothing opened, served or changed. True unless the file isn't
// there; a file a click would refuse for another reason still gets its chip and says why when clicked.
export const PRESENT_MAX = 64

export async function presentFiles(root: string, given: unknown, rules: OpenRules): Promise<boolean[]> {
  if (!Array.isArray(given)) return []
  const out: boolean[] = []
  for (const p of given.slice(0, PRESENT_MAX)) {
    const plan = await planOpen(root, p, rules).catch(() => null)
    out.push(!!plan && !(plan.how === 'error' && plan.message === ARTIFACT_MESSAGES.missing))
  }
  return out
}

// ---- The answer to a click (artifactsControl.ts gives it Electron's parts) ----

export interface OpenDeps extends OpenRules {
  openPath(full: string): Promise<string> // shell.openPath: '' when it opened, else what went wrong
  showInFolder(full: string): void // shell.showItemInFolder
  servePage(full: string, projectRoot: string): Promise<string> // a page's address on this computer
  videoSrc(projectId: string, rel: string): string // a project video (or sound: the same /m/ address) for the viewer
}

const answerError = (message: string): ArtifactOpenResult => ({ action: 'error', message })

export async function answerOpen(project: { id: string; path: string }, req: { path?: unknown; url?: unknown } | undefined, d: OpenDeps): Promise<ArtifactOpenResult> {
  if (typeof req?.url === 'string') {
    const plan = planUrl(req.url)
    return plan.ok ? { action: 'browser', url: plan.url } : answerError(plan.message)
  }
  const plan = await planOpen(project.path, req?.path, d)
  // A picture the Disk clean-up removed: say so (the window shows its plain note), not an error.
  // `gone`: the file isn't there any more, so the chip shows "no longer available".
  if (plan.how === 'error') {
    const message = typeof req?.path === 'string' ? missingPictureMessage(req.path, plan.message) : plan.message
    return plan.message === ARTIFACT_MESSAGES.missing ? { action: 'error', message, gone: true } : answerError(message)
  }
  try {
    switch (plan.how) {
      case 'folder':
        d.showInFolder(plan.full)
        return { action: 'folder', name: plan.name }
      case 'system':
        return (await d.openPath(plan.full)) ? answerError(ARTIFACT_MESSAGES.failed) : { action: 'system', name: plan.name }
      case 'page':
        return { action: 'browser', url: await d.servePage(plan.full, project.path) }
    }
    switch (plan.kind) {
      case 'page':
        return { action: 'browser', url: await d.servePage(plan.full, project.path) }
      case 'image': {
        const size = (await fs.promises.stat(plan.full)).size
        if (size > MAX_IMAGE_BYTES) return answerError(ARTIFACT_MESSAGES.tooBig)
        const ext = plan.name.slice(plan.name.lastIndexOf('.') + 1).toLowerCase()
        const data = await fs.promises.readFile(plan.full)
        return { action: 'image', name: plan.name, src: `data:${IMAGE_MIME[ext] ?? 'image/png'};base64,${data.toString('base64')}` }
      }
      case 'video':
        return { action: 'video', name: plan.name, src: d.videoSrc(project.id, plan.rel) }
      case 'audio':
        return { action: 'audio', name: plan.name, src: d.videoSrc(project.id, plan.rel) }
      case 'markdown': {
        // Only the start of a very long file; text only (the reader draws it as formatted words, nothing runs).
        const handle = await fs.promises.open(plan.full, 'r')
        try {
          const buf = Buffer.alloc(MAX_MARKDOWN_BYTES + 1)
          const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
          const clipped = bytesRead > MAX_MARKDOWN_BYTES
          return { action: 'markdown', name: plan.name, text: buf.subarray(0, Math.min(bytesRead, MAX_MARKDOWN_BYTES)).toString('utf8'), clipped }
        } finally {
          await handle.close()
        }
      }
      case 'system':
        return (await d.openPath(plan.full)) ? answerError(ARTIFACT_MESSAGES.failed) : { action: 'system', name: plan.name }
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { action: 'error', message: isPictureFile(plan.name) ? PICTURE_CLEARED_TEXT : ARTIFACT_MESSAGES.missing, gone: true }
    return answerError(e instanceof HtmlServeError ? e.message : ARTIFACT_MESSAGES.failed)
  }
}

// A picture copy Evani.App keeps with the conversation (keptPicturesCore.ts), shown in its own viewer under the
// original's name. Its folder is Evani.App's own, so it skips the project rules; null: it can't be read.
export async function answerKeptImage(file: string, name: string): Promise<ArtifactOpenResult | null> {
  try {
    const size = (await fs.promises.stat(file)).size
    if (size > MAX_IMAGE_BYTES) return answerError(ARTIFACT_MESSAGES.tooBig)
    const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
    const data = await fs.promises.readFile(file)
    return { action: 'image', name, src: `data:${IMAGE_MIME[ext] ?? 'image/png'};base64,${data.toString('base64')}` }
  } catch {
    return null
  }
}

// Any copy Evani.App keeps with the conversation (keptPicturesCore.ts), opened the way its original would be, under
// the original's name: a picture in the viewer, a note in the reader, a page served from its kept folder (with the
// files it loads) to the Browser tab, a video or document with the computer's own app. Its folder is Evani.App's own,
// so it skips the project rules; it is still judged by the original's name (nothing that could run is kept or opened).
// null: it can't be read.
export async function answerKept(
  kept: { file: string; root: string },
  name: string,
  d: Pick<OpenDeps, 'openPath' | 'servePage'>
): Promise<ArtifactOpenResult | null> {
  const kind = kindOfFile(name)
  if (!kind || kindOfFile(kept.file) !== kind) return null
  try {
    const st = await fs.promises.stat(kept.file)
    if (!st.isFile()) return null
    switch (kind) {
      case 'image':
        if (st.size <= MAX_IMAGE_BYTES) return await answerKeptImage(kept.file, name)
        return (await d.openPath(kept.file)) ? answerError(ARTIFACT_MESSAGES.failed) : { action: 'system', name }
      case 'page':
        return { action: 'browser', url: await d.servePage(kept.file, kept.root) }
      case 'markdown': {
        const handle = await fs.promises.open(kept.file, 'r')
        try {
          const buf = Buffer.alloc(MAX_MARKDOWN_BYTES + 1)
          const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
          return { action: 'markdown', name, text: buf.subarray(0, Math.min(bytesRead, MAX_MARKDOWN_BYTES)).toString('utf8'), clipped: bytesRead > MAX_MARKDOWN_BYTES }
        } finally {
          await handle.close()
        }
      }
      case 'video':
      case 'audio':
      case 'system':
        if (!isSafeForSystem(kept.file)) return null
        return (await d.openPath(kept.file)) ? answerError(ARTIFACT_MESSAGES.failed) : { action: 'system', name }
    }
  } catch (e) {
    if (e instanceof HtmlServeError) return answerError(e.message)
    return null
  }
  return null
}

// What a click should do with an address: only pages on this computer.
export function planUrl(given: unknown): { ok: true; url: string } | { ok: false; message: string } {
  const url = localUrlOf(given)
  return url ? { ok: true, url } : { ok: false, message: ARTIFACT_MESSAGES.badAddress }
}

// What a worker made, from its saved tool calls and its report (its transcript).
export function artifactsOfScan(tools: { name: string; input: string; isError?: boolean }[], report: string, root: string): Artifact[] {
  const out: Artifact[] = []
  const add = (list: Artifact[]) => {
    for (const a of list) if (!out.some((o) => o.key === a.key)) out.push(a)
  }
  for (const t of tools) {
    const like: ToolLike = { name: t.name, input: t.input, isError: t.isError, done: true }
    add(artifactsFromTool(like, root))
  }
  add(artifactsFromTool({ name: 'Agent', input: '{}', output: report, done: true }, root))
  return out
}
