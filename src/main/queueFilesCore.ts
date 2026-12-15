// The root marker picks one immutable generation name. Migration never
// promotes an incomplete directory. Within it each project has a single
// replaceable record and immutable, content-addressed image payloads.
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ImageAttachment, MessageQueue } from '../shared/types'
import type { SavePart } from './saveThreadCore'

export const QUEUE_LAYOUT = 'evani-project-queues'
const VERSION = 2
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
export const projectKey = (project: string) => digest(JSON.stringify(project)).slice(0, 32)
export const queueRoot = (file: string) => file + '.d'
export const generationName = () => randomBytes(12).toString('hex')
export function queueMarker(generation: string) {
  return { version: VERSION, layout: QUEUE_LAYOUT, generation }
}
export function queueGeneration(raw: Record<string, unknown>): string | undefined {
  return raw.version === VERSION && raw.layout === QUEUE_LAYOUT && typeof raw.generation === 'string'
    && /^[a-f0-9]{24}$/.test(raw.generation) ? raw.generation : undefined
}

export function checkedDirectory(dir: string, optional = false): void {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
  if (!stat && optional) return
  if (!stat?.isDirectory() || stat.isSymbolicLink()) throw Error('The saved queue directory is unavailable.')
}

type StoredPicture = { mediaType: string; blob: string }
export type ImageIndex = Map<string, string> // immutable data string -> digest, only while referenced
type WithImages<T> = { images?: T[] }

// Do not walk unrelated or extension fields. In particular a message ID,
// owner, or the user's own JSON text cannot turn into an attachment path.
function mapPictures<T, U>(queue: MessageQueue, convert: (p: T) => U) {
  function row<M extends WithImages<ImageAttachment>>(m: M) {
    if (m.images === undefined) return m
    if (!Array.isArray(m.images)) throw Error('Invalid attachment list.')
    return { ...m, images: (m.images as unknown as T[]).map(convert) }
  }
  return {
    ...queue, chat: queue.chat.map(row), threads: queue.threads.map(row),
    ...(queue.skipped ? { skipped: queue.skipped.map(row) } : {})
  }
}

// A single submission can have twenty pictures. Encode bounded pieces so
// the event loop can run between them. The writer takes ownership of these
// dedicated buffers, never the originals used for a later retry.
const SLICE = 256 * 1024
const encoder = new TextEncoder()
function* pack(data: string) {
  const hash = createHash('sha256')
  const chunks: Uint8Array<ArrayBuffer>[] = []
  for (let from = 0; from < data.length;) {
    let to = Math.min(from + SLICE, data.length)
    const last = data.charCodeAt(to - 1)
    if (to < data.length && last >= 0xd800 && last <= 0xdbff) to--
    const chunk = encoder.encode(data.slice(from, to))
    hash.update(chunk)
    chunks.push(chunk)
    from = to
    yield
  }
  return { blob: hash.digest('hex'), chunks }
}

export function* projectRecord(dir: string, projectId: string, queue: MessageQueue, background: boolean, previous?: ImageIndex) {
  const key = projectKey(projectId)
  const parts: SavePart[] = []
  const images: ImageIndex = new Map()
  const imageFile = (blob: string) => path.join(dir, key + '-' + blob + '.b64')
  for (const list of [queue.chat, queue.threads, queue.skipped ?? []]) {
    for (const row of list) for (const { data } of row.images ?? []) {
      if (images.has(data)) continue
      const existing = previous?.get(data)
      if (existing) images.set(data, existing)
      else if (background) {
        const { blob, chunks } = yield* pack(data)
        parts.push({ file: imageFile(blob), chunks })
        images.set(data, blob)
      } else {
        const blob = digest(data)
        parts.push({ file: imageFile(blob), text: data })
        images.set(data, blob)
      }
    }
  }
  const saved = mapPictures<ImageAttachment, StoredPicture>(queue, picture => {
    const { data, ...rest } = picture
    return { ...rest, blob: images.get(data)! }
  })
  const retire: string[] = []
  if (previous) for (const [data, blob] of previous) if (!images.has(data)) retire.push(imageFile(blob))
  // Even an empty queue has a durable, authoritative record. Never consult a
  // stale pre-migration copy for a project that has since been drained.
  parts.push({ file: path.join(dir, key + '.json'), json: { version: VERSION, projectId, queue: saved } })
  return { images, parts, retire }
}

export function readProjectRecord(dir: string, key: string, raw: unknown) {
  const data = raw as { version: unknown; projectId: unknown; queue: MessageQueue } | null
  if (!data || data.version !== VERSION || typeof data.projectId !== 'string' || !data.projectId || projectKey(data.projectId) !== key) {
    throw Error('Invalid queue record.')
  }
  const images: ImageIndex = new Map()
  const decoded = new Map<string, string>()
  const queue = mapPictures<StoredPicture, ImageAttachment>(data.queue, picture => {
    const { blob, ...rest } = picture
    if (typeof blob !== 'string' || !/^[a-f0-9]{64}$/.test(blob) || 'data' in picture) throw Error('Invalid saved picture reference.')
    let payload = decoded.get(blob)
    if (payload === undefined) {
      const file = path.join(dir, key + '-' + blob + '.b64')
      if (!fs.lstatSync(file).isFile()) throw Error('Invalid picture file.')
      payload = fs.readFileSync(file, 'utf8')
      if (digest(payload) !== blob) throw Error('Damaged picture.')
      decoded.set(blob, payload)
      images.set(payload, blob)
    }
    return { ...rest, data: payload }
  })
  return { projectId: data.projectId, queue, images }
}
