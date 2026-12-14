// The path guard for the Viewer's asset protocol (see assetProtocol.ts).
// A URL path from the renderer is untrusted: it must name a file inside the
// project folder, by a plain relative path, with an asset extension. No "..",
// no drive letters or UNC paths, no Windows device names or alternate data
// streams, nothing inside .git, and no symlink or junction that leads out of
// the folder. No Electron here, so the tests run it in Node.

import fs from 'node:fs'
import path from 'node:path'
import { SERVED_EXTENSIONS, extOf } from '../shared/viewer'

export const MAX_SERVED_BYTES = 512 * 1024 * 1024

export class GuardError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\\/:*?"<>|\x00-\x1f]/

function checkSegment(part: string): void {
  if (!part || part === '.' || part === '..') throw new GuardError('Bad path', 400)
  if (BAD_CHARS.test(part)) throw new GuardError('Bad path', 400)
  // Windows quietly drops trailing dots and spaces, so "a.glb." would be "a.glb".
  if (/[. ]$/.test(part)) throw new GuardError('Bad path', 400)
  if (DEVICE_NAME.test(part)) throw new GuardError('Bad path', 400)
  if (part.toLowerCase() === '.git') throw new GuardError('Not served', 403)
}

// A relative path (forward slashes) that's safe to join to the project
// folder, with one of the allowed extensions. Returns it, or throws a GuardError.
export function checkRelPath(rel: string, extensions: Set<string> = SERVED_EXTENSIONS): string {
  if (typeof rel !== 'string' || !rel) throw new GuardError('No file named', 400)
  rel.split('/').forEach(checkSegment)
  if (!extensions.has(extOf(rel))) throw new GuardError('Not an asset type the viewer serves', 403)
  return rel
}

// A relative path (forward slashes) that's safe to join to the project folder,
// whatever its type ('' is the folder itself). Returns it, or throws a GuardError.
export function checkPlainRel(rel: string): string {
  if (typeof rel !== 'string') throw new GuardError('No file named', 400)
  if (rel) rel.split('/').forEach(checkSegment)
  return rel
}

// URL path segments (still percent-encoded) to a clean relative path, or a GuardError.
export function relFromSegments(segments: string[], extensions: Set<string> = SERVED_EXTENSIONS): string {
  if (!segments.length) throw new GuardError('No file named', 400)
  const parts = segments.map((raw) => {
    try {
      return decodeURIComponent(raw)
    } catch {
      throw new GuardError('Bad path', 400)
    }
  })
  // Checked after decoding, so %2F, %5C and %2E%2E can't sneak a separator or ".." in.
  parts.forEach(checkSegment)
  return checkRelPath(parts.join('/'), extensions)
}

const caseless = process.platform === 'win32' || process.platform === 'darwin'
function inside(base: string, full: string): boolean {
  const b = caseless ? base.toLowerCase() : base
  const f = caseless ? full.toLowerCase() : full
  return f.startsWith(b.endsWith(path.sep) ? b : b + path.sep)
}

// Check a relative path is a real file inside the project, following any
// symlinks or junctions to where they really lead. Returns that real path.
export async function resolveInProject(root: string, rel: string, maxBytes = MAX_SERVED_BYTES): Promise<{ full: string; size: number }> {
  const base = path.resolve(root)
  const full = path.resolve(base, ...rel.split('/'))
  if (!inside(base, full)) throw new GuardError('Outside the project', 403)
  let real: string
  let realBase: string
  try {
    ;[real, realBase] = await Promise.all([fs.promises.realpath(full), fs.promises.realpath(base)])
  } catch {
    throw new GuardError('Not found', 404)
  }
  if (!inside(realBase, real)) throw new GuardError('Outside the project', 403)
  const stat = await fs.promises.stat(real).catch(() => null)
  if (!stat || !stat.isFile()) throw new GuardError('Not found', 404)
  if (stat.size > maxBytes) throw new GuardError('Too large', 413)
  return { full: real, size: stat.size }
}

export const MIME_TYPES: Record<string, string> = {
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
  bin: 'application/octet-stream',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
  bmp: 'image/bmp',
  ktx2: 'image/ktx2',
  wasm: 'application/wasm',
  js: 'text/javascript',
  // Audio and video for the players on "What to check" cards (the /m/ route only).
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  m4a: 'audio/mp4',
  flac: 'audio/flac',
  aac: 'audio/aac',
  weba: 'audio/webm',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime'
}

// What the /m/ route serves (src/shared/cardFiles.ts PLAYABLE_EXTENSIONS).
export const MEDIA_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'flac', 'aac', 'weba', 'mp4', 'webm', 'mov'])

export const mimeFor = (rel: string) => MIME_TYPES[extOf(rel)] ?? 'application/octet-stream'
