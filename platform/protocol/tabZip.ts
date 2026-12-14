// The tab ZIP as the gallery server reads it: the same small, strict dialect as Evani.App's
// src/main/customTabZipCore.ts (ordinary files and folders, stored or deflated, one disk, no
// encryption, ZIP64, links, extra paths or appended data), read in memory, never extracted.
// Own code; kept separate because the server can't import the app's files. The ZIP reading itself
// is strictZip.ts (Evani.commons reads its packages with it too).
import { readStrictZip, type ZipFile } from './strictZip.ts'
import { MAX_GALLERY_ZIP_BYTES, readGalleryManifest, type GalleryManifest } from './tabGallery.ts'

export const MAX_TAB_FILE_BYTES = 2 * 1024 * 1024
export const MAX_TAB_BYTES = 10 * 1024 * 1024
export const MAX_TAB_FILES = 300

// The file kinds a tab may hold (mirror of src/main/artifactServe.ts SERVED).
export const TAB_FILE_TYPES = new Set(['html', 'htm', 'css', 'js', 'mjs', 'json', 'map', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'woff', 'woff2', 'ttf', 'otf', 'mp4', 'webm', 'mov', 'mp3', 'wav', 'ogg', 'm4a', 'txt', 'csv', 'xml', 'wasm', 'glb', 'gltf', 'bin', 'hdr', 'ktx2'])

export type { ZipFile } from './strictZip.ts'

// A path inside a tab: plain ASCII, forward slashes, nothing hidden, no private or runtime state.
export function zipPathProblem(rel: string, directory = false): string | null {
  if (!rel || rel.length > 200 || rel.includes('\\') || rel.startsWith('/') || /^[a-z]:/i.test(rel)) return 'A ZIP path is not a plain path inside the tab.'
  if (/[^\x20-\x7e]/.test(rel)) return 'ZIP paths must use plain ASCII names.'
  for (const part of rel.split('/')) {
    if (!part || part === '.' || part === '..' || part.startsWith('.') || /[. ]$/.test(part) || /[:*?"<>|%#~]/.test(part) || part.length > 100 || part.trim() !== part) return 'A ZIP path is ambiguous or hidden.'
    if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9]|clock\$)(\..*)?$/i.test(part)) return 'A ZIP path uses a name Windows keeps for itself.'
    if (/^(data|cache|caches|logs?|quarantine|node_modules|credentials?|secrets?|tokens?|sessions?|storage|runtime|state)(\.|$)/i.test(part) || /(^|[._-])(passwords?|credentials?|secrets?|tokens?|api[-_]?keys?|permissions|grants)([._-]|$)/i.test(part) || /\.(key|pem|pfx|p12|p8|db|sqlite|log)$/i.test(part))
      return 'Private or runtime files can’t be shared in a tab.'
  }
  if (!directory && !TAB_FILE_TYPES.has((/\.([a-z0-9]+)$/i.exec(rel)?.[1] ?? '').toLowerCase())) return `“${rel}” is a kind of file a tab can’t hold.`
  return null
}

// Throws plain words on anything outside the dialect.
export function readGalleryZip(input: Buffer): { manifest: GalleryManifest; files: ZipFile[] } {
  if (input.length > MAX_GALLERY_ZIP_BYTES) throw new Error('The ZIP is empty or too big.')
  const files = readStrictZip(input, {
    maxZipBytes: MAX_GALLERY_ZIP_BYTES,
    maxFiles: MAX_TAB_FILES,
    maxTotalBytes: MAX_TAB_BYTES,
    maxFileBytes: MAX_TAB_FILE_BYTES,
    pathProblem: zipPathProblem,
    words: 'tab',
    overLimit: 'The tab’s files are over the size limit (2 MB a file, 10 MB in all).'
  })
  const utf8 = new TextDecoder('utf-8', { fatal: true })
  const manifestFile = files.find((f) => f.path === 'tab.json')
  if (!manifestFile || manifestFile.body.length > 64 * 1024) throw new Error('A small tab.json is needed at the top of the ZIP.')
  let raw: unknown
  try {
    raw = JSON.parse(utf8.decode(manifestFile.body).replace(/^﻿/, ''))
  } catch {
    throw new Error('tab.json isn’t valid JSON.')
  }
  const manifest = readGalleryManifest(raw)
  if (typeof manifest === 'string') throw new Error(manifest)
  if (!files.some((f) => f.path === manifest.entry)) throw new Error(`The tab’s page “${manifest.entry}” is missing from the ZIP.`)
  return { manifest, files }
}
