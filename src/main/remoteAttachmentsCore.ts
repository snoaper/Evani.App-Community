import { createHash } from 'node:crypto'
import { checkImages, MAX_IMAGES } from '../shared/imageAttach'
import { PHONE_CHUNK, PHONE_FILE_EXT, PHONE_MAX_FILE, PHONE_MAX_PAYLOAD, type PhonePayload } from '../shared/remoteComposer'

const TTL = 30 * 60_000
const LIMIT = 80 * 1024 * 1024
const fail = (message: string): never => { throw Error(message) }
const bytes = (data: unknown, max: number): Buffer => {
  if (typeof data !== 'string' || data.length > max || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return fail('The attachment could not be read. Choose it again.')
  const decoded = Buffer.from(data, 'base64')
  if (decoded.toString('base64') !== data) return fail('The attachment could not be read. Choose it again.')
  return decoded
}
export function phonePayload(raw: unknown): PhonePayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('Invalid attachments.')
  const o = raw as PhonePayload
  const images = checkImages(o.images, MAX_IMAGES)
  for (const image of images) {
    const b = bytes(image.data, PHONE_MAX_FILE)
    const valid = image.mediaType === 'image/png' ? b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      : image.mediaType === 'image/jpeg' ? b[0] === 255 && b[1] === 216 && b[2] === 255
        : image.mediaType === 'image/gif' ? /^GIF8[79]a$/.test(b.subarray(0, 6).toString())
          : b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP'
    if (!valid) return fail('A picture has the wrong file type. Choose a PNG, JPEG, GIF or WebP picture.')
  }
  if (!Array.isArray(o.files) || o.files.length > 10) return fail('Up to 10 files can go with one message.')
  const files = o.files.map(f => {
    if (!f || typeof f.name !== 'string' || f.name.length > 160 || /[\\/:\x00-\x1f\x7f]/.test(f.name) || !PHONE_FILE_EXT.test(f.name)) return fail('Unsupported file. Choose a text, source, CSV, JSON or PDF file.')
    const b = bytes(f.data, Math.ceil(PHONE_MAX_FILE * 4 / 3) + 4)
    if (!b.length || b.length > PHONE_MAX_FILE) return fail('Files must be nonempty and at most 10 MB.')
    if (/\.pdf$/i.test(f.name)) {
      if (b.subarray(0, 5).toString() !== '%PDF-') return fail('That file is not a PDF.')
    } else {
      try { new TextDecoder('utf-8', { fatal: true }).decode(b) } catch { return fail('Text files must use UTF-8.') }
      if (b.includes(0)) return fail('That file contains binary data. Choose a text or PDF file.')
    }
    return { name: f.name, data: f.data }
  })
  return { images, files }
}

// Ownership includes the authenticated device, project and client request ID.
// Retried chunks and a lost acceptance reply are idempotent, including while a send is pending.
export function createPhoneUploads(now = Date.now) {
  const entries = new Map<string, { at: number; chunks: string[]; chunkHashes: string[]; size: number; hash?: string; result?: Promise<unknown> }>()
  const key = (device: string, project: string, id: string) => {
    if (!device || !/^[a-zA-Z0-9_-]{16,80}$/.test(id)) return fail('Invalid phone attachment request.')
    return JSON.stringify([device, project, id])
  }
  const sweep = () => { for (const [k, e] of entries) if (!e.result && now() - e.at > TTL) entries.delete(k) }
  return {
    chunk(device: string, project: string, id: string, index: number, data: string) {
      sweep()
      const k = key(device, project, id)
      if (!Number.isSafeInteger(index) || index < 0 || typeof data !== 'string' || !data.length || data.length > PHONE_CHUNK) return fail('Invalid attachment chunk.')
      let e = entries.get(k)
      if (!e) {
        if (index !== 0 || entries.size >= 1024 || [...entries.values()].filter(v => !v.result).length >= 16) return fail('Attachment expired or busy. Choose it again.')
        e = { at: now(), chunks: [], chunkHashes: [], size: 0 }; entries.set(k, e)
      }
      const chunkHash = createHash('sha256').update(data).digest('hex')
      if (e.result) {
        if (e.chunkHashes[index] !== chunkHash) return fail('Attachment changed during transfer.')
        return { accepted: true }
      }
      if (index < e.chunks.length) {
        if (e.chunks[index] !== data) return fail('Attachment changed during transfer.')
        return { accepted: true }
      }
      if (index !== e.chunks.length || e.size + data.length > PHONE_MAX_PAYLOAD || [...entries.values()].reduce((n, v) => n + v.size, 0) + data.length > LIMIT) return fail('Attachments are too large or out of order. Remove a file and retry.')
      e.chunks.push(data); e.chunkHashes.push(chunkHash); e.size += data.length; e.at = now()
      return { accepted: true }
    },
    async submit(device: string, project: string, id: string, text: string, mode: string, send: (payload: PhonePayload) => Promise<unknown>, direct = false) {
      sweep()
      const k = key(device, project, id), e = entries.get(k)
      if (!e) return fail('Attachments expired. Choose them again.')
      const hash = createHash('sha256').update(JSON.stringify([text, mode, direct])).digest('hex')
      if (e.hash && hash !== e.hash) return fail('This send already belongs to another message.')
      if (e.result) return e.result
      const payload = phonePayload(JSON.parse(e.chunks.join('')))
      if (!text.trim() && !payload.images.length && !payload.files.length) return fail('Add a message or attachment.')
      e.hash = hash
      e.result = Promise.resolve().then(() => send(payload))
      try {
        const result = await e.result
        e.chunks = []; e.size = 0
        // Keep bounded receipts for this process lifetime; never evict them into a duplicate send.
        return result
      } catch (error) { e.result = undefined; e.hash = undefined; throw error }
    }
  }
}
