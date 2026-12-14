// Answering one asset-protocol request (see assetProtocol.ts for the URL
// layout). No Electron here, so the tests run real requests through it.

import fs from 'node:fs'
import { Readable } from 'node:stream'
import { GuardError, MEDIA_EXTENSIONS, mimeFor, relFromSegments, resolveInProject } from './assetGuard'

export interface AssetSources {
  projectRoot: (projectId: string) => string | null
  headBlob: (projectId: string, rel: string) => Promise<Buffer>
  thumbFile: (name: string) => string | null
  shotFile: (projectId: string, name: string) => string | null
  decoderFile: (lib: string, name: string) => string | null
  // The X tab's Drafts: the full path of draft <postId>'s attachment number <index>, exactly
  // as recorded on that draft (null: no such draft or attachment). Only videos are served.
  draftMedia?: (projectId: string, postId: string, index: number) => string | null
  // Something shown in the orchestrator's chat (src/main/chatEmbedsCore.ts embedFileOf): one file of one item, inside
  // Evani.App's own copy (or, with no copy, its original's folder). Null: not one of its files.
  chatEmbedFile?: (projectId: string, embedId: string, key: string, segments: string[]) => string | null
}

// What the chat's inline viewers load (the /ce/ route): pictures, videos, sound, models with what they load, and PDFs.
const EMBED_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', svg: 'image/svg+xml',
  ktx2: 'image/ktx2', tga: 'image/x-tga', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', aac: 'audio/aac', weba: 'audio/webm',
  glb: 'model/gltf-binary', gltf: 'model/gltf+json', bin: 'application/octet-stream', fbx: 'application/octet-stream', obj: 'text/plain; charset=utf-8',
  mtl: 'text/plain; charset=utf-8', stl: 'model/stl', ply: 'application/octet-stream', pdf: 'application/pdf'
}
const embedTypeOf = (name: string): string => EMBED_TYPES[name.slice(name.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream'

const DRAFT_VIDEO = /\.(?:mp4|m4v|webm|mov)$/i
const DRAFT_VIDEO_TYPES: Record<string, string> = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime' }

const baseHeaders = {
  // Only holders of the per-launch token can build a URL, so any origin may
  // read the answer (the app's own origin is "null" under file://).
  'access-control-allow-origin': '*',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; sandbox"
}

function reply(status: number, text: string): Response {
  return new Response(text, { status, headers: { ...baseHeaders, 'content-type': 'text/plain; charset=utf-8' } })
}

function fileReply(data: Buffer, name: string, cache: string): Response {
  return new Response(data as unknown as BodyInit, {
    status: 200,
    headers: { ...baseHeaders, 'content-type': mimeFor(name), 'content-length': String(data.length), 'cache-control': cache }
  })
}

const MAX_MEDIA_BYTES = 8 * 1024 ** 3

// One media file the caller has already chosen (Evani.Live's intro video): streamed with byte ranges.
export async function serveMediaFile(request: Request, full: string): Promise<Response> {
  const stat = await fs.promises.stat(full)
  if (!stat.isFile() || stat.size > MAX_MEDIA_BYTES) return new Response('Not found', { status: 404 })
  return mediaReply(request, full, stat.size, full)
}

// Audio or video for a card's player: streamed, with byte ranges so it can seek.
async function mediaReply(request: Request, full: string, size: number, name: string, type = mimeFor(name), pdf = false): Promise<Response> {
  const headers: Record<string, string> = { ...baseHeaders, 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'no-cache' }
  // A PDF is drawn by the engine's own PDF viewer, which a sandboxing policy would refuse: no policy on it (it is data,
  // never a page of Evani.App's, and the chat shows it in a frame of its own).
  if (pdf) delete headers['content-security-policy']
  const range = /^bytes=(\d*)-(\d*)$/.exec((request.headers.get('range') ?? '').trim())
  let start = 0
  let end = size - 1
  let status = 200
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1])
      end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
    } else {
      start = Math.max(0, size - Number(range[2])) // the last N bytes
    }
    if (start > end || start >= size) {
      return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${size}` } })
    }
    status = 206
    headers['content-range'] = `bytes ${start}-${end}/${size}`
  }
  headers['content-length'] = String(Math.max(0, end - start + 1))
  if (request.method === 'HEAD' || size === 0) return new Response(null, { status, headers })
  const stream = Readable.toWeb(fs.createReadStream(full, { start, end })) as unknown as BodyInit
  return new Response(stream, { status, headers })
}

export async function serveAssetRequest(request: Request, token: string, sources: AssetSources): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return reply(405, 'Method not allowed')
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return reply(400, 'Bad URL')
  }
  if (url.host !== token) return reply(403, 'Forbidden')
  const [area, ...rest] = url.pathname.split('/').slice(1)
  try {
    if (area === 'p' && rest.length >= 2) {
      const [projectId, ...segments] = rest
      const root = sources.projectRoot(projectId)
      if (!root) return reply(404, 'Unknown project')
      if (segments[0] === ':head') {
        const rel = relFromSegments(segments.slice(1))
        return fileReply(await sources.headBlob(projectId, rel), rel, 'no-store')
      }
      const rel = relFromSegments(segments)
      const { full } = await resolveInProject(root, rel)
      return fileReply(await fs.promises.readFile(full), rel, 'no-cache')
    }
    if (area === 'm' && rest.length >= 2) {
      // Audio and video in the project, for the players on "What to check" cards.
      const [projectId, ...segments] = rest
      const root = sources.projectRoot(projectId)
      if (!root) return reply(404, 'Unknown project')
      const rel = relFromSegments(segments, MEDIA_EXTENSIONS)
      const { full, size } = await resolveInProject(root, rel, MAX_MEDIA_BYTES)
      return mediaReply(request, full, size, rel)
    }
    if (area === 'xd' && rest.length === 3) {
      // A draft's attached video, for the X tab's Drafts player: only a path recorded on that
      // draft, only a video, only a plain file (no folders, devices or network shares).
      const [projectId, postId, rawIndex] = rest
      if (!/^\d{1,3}$/.test(rawIndex) || !/^[\w-]{1,100}$/.test(postId)) return reply(400, 'Bad URL')
      const full = sources.draftMedia?.(projectId, postId, Number(rawIndex)) ?? null
      if (!full) return reply(404, 'Not found')
      if (!DRAFT_VIDEO.test(full) || !/^(?:[A-Za-z]:[\\/]|\/(?![\\/]))/.test(full) || /[\x00-\x1f]/.test(full)) return reply(403, 'Not a draft video')
      const stat = await fs.promises.stat(full)
      if (!stat.isFile() || stat.size > MAX_MEDIA_BYTES) return reply(403, 'Not a draft video')
      return mediaReply(request, full, stat.size, full, DRAFT_VIDEO_TYPES[full.slice(full.lastIndexOf('.') + 1).toLowerCase()])
    }
    if (area === 'ce' && rest.length >= 4) {
      // Something shown in the orchestrator's chat: /ce/<project id>/<embed id>/<item key>/<its path>.
      const [projectId, embedId, key, ...segments] = rest
      const full = sources.chatEmbedFile?.(projectId, embedId, key, segments) ?? null
      if (!full) return reply(404, 'Not found')
      const stat = await fs.promises.stat(full)
      if (!stat.isFile() || stat.size > MAX_MEDIA_BYTES) return reply(404, 'Not found')
      const type = embedTypeOf(full)
      return mediaReply(request, full, stat.size, full, type, type === 'application/pdf')
    }
    const file =
      area === 'thumbs' && rest.length === 1
        ? sources.thumbFile(rest[0])
        : area === 'shots' && rest.length === 2
          ? sources.shotFile(rest[0], rest[1])
          : area === 'decoders' && rest.length === 2
            ? sources.decoderFile(rest[0], rest[1])
            : null
    if (!file) return reply(404, 'Not found')
    const cache = area === 'decoders' ? 'max-age=86400' : 'max-age=31536000, immutable'
    return fileReply(await fs.promises.readFile(file), rest[rest.length - 1], cache)
  } catch (error) {
    if (error instanceof GuardError) return reply(error.status, error.message)
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return reply(404, 'Not found')
    return reply(500, 'Could not read the file')
  }
}
