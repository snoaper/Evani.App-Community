// Attachments for Evani Cloud media requests (pictures, videos, audio from the
// project). Files are resolved inside the project only (no links, no paths that
// leave it), checked from their real bytes against the model's capability entry
// before anything reaches the server, and uploaded only after the user approved
// the request, to the account's private upload area. Bytes are re-read and
// re-hashed at upload time, so a file changed after approval is never sent.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { MEDIA_INPUT_MAX_BYTES, MEDIA_SLOT_NAMES, MediaCapabilityError, checkMediaRequest, inspectMediaBytes, mediaCapability, refFromFacts, type MediaAttachments, type MediaRef, type MediaSlotName } from '../shared/cloudMediaCapabilities'

export type MediaFileRequest = Partial<Record<'firstFrame' | 'lastFrame' | 'audio' | 'sourceImage', string> & Record<'referenceImages' | 'referenceVideos' | 'referenceAudios', string[]>>
export interface ResolvedAttachment { slot: MediaSlotName; file: string; relative: string; ref: MediaRef }
const LIST_SLOTS = new Set<MediaSlotName>(['referenceImages', 'referenceVideos', 'referenceAudios'])
const MAX_FILE_BYTES = Math.max(...Object.values(MEDIA_INPUT_MAX_BYTES))
const fold = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value
const refuse = (message: string): never => { throw new MediaCapabilityError(message) }

// A project file the user named: inside the real project folder, a plain file
// (no symbolic link or junction on the way), no bigger than the largest slot.
export function projectMediaFile(projectPath: string, requested: unknown): { file: string; relative: string } {
  if (typeof requested !== 'string' || !requested.trim() || requested.length > 1024 || requested.includes('\0')) return refuse('Give each attachment as a file path inside this project.')
  const root = fs.realpathSync.native(projectPath), file = path.resolve(root, requested), relative = path.relative(root, file)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return refuse(`${requested} is outside this project. Attach files from inside the project folder.`)
  let current = root
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part)
    let stat: fs.Stats
    try { stat = fs.lstatSync(current) } catch { return refuse(`${requested} was not found in this project.`) }
    if (stat.isSymbolicLink()) return refuse(`${requested} goes through a link; attach the real file instead.`)
  }
  const stat = fs.lstatSync(file)
  if (!stat.isFile()) return refuse(`${requested} is not a file.`)
  if (fold(fs.realpathSync.native(file)) !== fold(file)) return refuse(`${requested} leaves the project folder.`)
  if (stat.size > MAX_FILE_BYTES) return refuse(`${requested} is ${Math.round(stat.size / 1024 / 1024)} MB; attachments are at most ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MB.`)
  return { file, relative: relative.split(path.sep).join('/') }
}
function readBounded(file: string): Buffer {
  const fd = fs.openSync(file, 'r')
  try {
    const size = fs.fstatSync(fd).size
    if (size > MAX_FILE_BYTES) return refuse('An attachment grew past the size limit.')
    const bytes = Buffer.alloc(size)
    let at = 0
    while (at < size) { const n = fs.readSync(fd, bytes, at, size - at, at); if (!n) break; at += n }
    return at === size ? bytes : refuse('An attachment changed while it was read.')
  } finally { fs.closeSync(fd) }
}

// Resolves and inspects every named file. Returns the checked references (sent
// to the server, which re-checks the uploaded bytes) and the local files.
export function resolveMediaFiles(projectPath: string, files: unknown): { media?: MediaAttachments; attachments: ResolvedAttachment[] } {
  if (files === undefined) return { attachments: [] }
  if (!files || typeof files !== 'object' || Array.isArray(files)) return refuse('Attachments must be named by slot.')
  const given = files as Record<string, unknown>, media: Record<string, MediaRef | MediaRef[]> = {}, attachments: ResolvedAttachment[] = []
  for (const key of Object.keys(given)) if (!MEDIA_SLOT_NAMES.includes(key as MediaSlotName)) refuse(`"${key}" is not an attachment slot.`)
  for (const slot of MEDIA_SLOT_NAMES) {
    const value = given[slot]
    if (value === undefined) continue
    const list = LIST_SLOTS.has(slot) ? (Array.isArray(value) && value.length ? value : refuse(`Give ${slot} as a list of project files.`)) : [value]
    if (list.length > 50) refuse(`Too many files in ${slot}.`)
    const refs = list.map(requested => {
      const { file, relative } = projectMediaFile(projectPath, requested)
      let ref: MediaRef
      try { ref = refFromFacts(inspectMediaBytes(readBounded(file))) } catch (e) { return refuse(`${relative}: ${e instanceof Error ? e.message : 'could not be read.'}`) }
      attachments.push({ slot, file, relative, ref })
      return ref
    })
    media[slot] = LIST_SLOTS.has(slot) ? refs : refs[0]
  }
  return { ...(attachments.length ? { media: media as MediaAttachments } : {}), attachments }
}

// The local check that runs before any server call: the model's capability
// entry decides which attachments, options and limits are accepted.
export function checkMediaLocally(modelId: string, input: unknown): void {
  const raw = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>
  if (!mediaCapability(modelId)) {
    if (raw.options !== undefined || raw.media !== undefined) refuse('This model takes no attachments or options.')
    return
  }
  checkMediaRequest(modelId, { prompt: raw.prompt, seed: raw.seed === -1 ? undefined : raw.seed, negativePrompt: raw.negativePrompt, options: raw.options, media: raw.media })
}

export interface MediaUploadDeps {
  api(action: 'upload', body: Record<string, unknown>, owner: string): Promise<any>
  fetch: typeof fetch
}
const putTarget = (raw: unknown): { url: string; headers: Record<string, string> } => {
  const put = (raw as { put?: any })?.put
  if (!put || typeof put !== 'object' || put.method !== 'PUT' || typeof put.url !== 'string' || !put.headers || typeof put.headers !== 'object' || Object.values(put.headers).some(v => typeof v !== 'string')) throw Error('The server returned an invalid upload target.')
  const url = new URL(put.url)
  if (!(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)) || url.username || url.password) throw Error('The server returned an invalid upload target.')
  return { url: url.toString(), headers: put.headers }
}
// Uploads each approved file once. Sends exactly the signed headers.
export async function uploadMediaFiles(attachments: readonly ResolvedAttachment[], deps: MediaUploadDeps, owner: string, signal?: AbortSignal): Promise<void> {
  const done = new Set<string>()
  for (const a of attachments) {
    if (done.has(a.ref.sha256)) continue
    signal?.throwIfAborted()
    const bytes = readBounded(a.file)
    if (bytes.length !== a.ref.bytes || createHash('sha256').update(bytes).digest('hex') !== a.ref.sha256) throw Error(`${a.relative} changed after it was approved. Nothing was sent; start the request again.`)
    const reply = await deps.api('upload', { sha256: a.ref.sha256, mimeType: a.ref.mimeType, bytes: a.ref.bytes }, owner)
    if (reply?.exists !== true) {
      const put = putTarget(reply)
      let ok = false
      try {
        const response = await deps.fetch(put.url, { method: 'PUT', headers: put.headers, body: new Uint8Array(bytes), redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(300_000)]) : AbortSignal.timeout(300_000) })
        ok = response.ok; await response.body?.cancel()
      } catch { ok = false }
      if (!ok) throw Error(`${a.relative} could not be uploaded. Nothing was submitted or charged.`)
    }
    done.add(a.ref.sha256)
  }
}
export const attachmentSummary = (attachments: readonly ResolvedAttachment[]) => attachments.map(a => Object.freeze({ slot: a.slot, path: a.relative, ...a.ref }))
