// Serving the Design tab's live previews: a component card (<Name>.html) and
// what it loads (styles.css, _ds_bundle.js, React from _vendor/, fonts,
// images), on the Viewer's vibedeck-asset scheme but under a host of its own:
//
//   vibedeck-asset://ds-<per-project key>/<path in the project>
//
// The key is random per launch and per project (design.ts), and is not the
// Viewer's token: a preview's scripts only ever see their own project's key,
// so they can't reach the Viewer's files or another project's. Every path goes
// through the Viewer's path guard (assetGuard.ts: no "..", no device names or
// streams, nothing in .git, no symlink escapes) and must also be inside one of
// the project's design libraries (the folders its cards were found in), with
// a web file type. Only GET and HEAD. Pages get a Content-Security-Policy that
// allows their own scripts and styles and nothing from the network.
// No Electron here, so the tests run real requests through it.

import fs from 'node:fs'
import path from 'node:path'
import { GuardError, relFromSegments, resolveInProject } from './assetGuard'

export const DESIGN_HOST_PREFIX = 'ds-'
export const MAX_DESIGN_BYTES = 64 * 1024 * 1024

export const DESIGN_MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  cjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp4: 'video/mp4',
  webm: 'video/webm'
}
export const DESIGN_EXTENSIONS = new Set(Object.keys(DESIGN_MIME))

export interface DesignSite {
  root: string // the project folder
  libraries: string[] // relative folders previews may load from (never '')
  files: string[] // single cards outside any library (served alone)
}

export interface DesignServeSources {
  // The project behind a host, with its libraries (null: not a project's host).
  site(host: string): Promise<DesignSite | null>
}

const extOf = (rel: string) => {
  const name = rel.slice(rel.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

// The page's own origin is named as well as 'self': a sandboxed frame's origin is opaque.
export function previewCsp(origin: string): string {
  const own = `'self' ${origin}`
  return [
    "default-src 'none'",
    `script-src ${own} 'unsafe-inline'`,
    `style-src ${own} 'unsafe-inline'`,
    `img-src ${own} data: blob:`,
    `font-src ${own} data:`,
    `media-src ${own}`,
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    'sandbox allow-scripts'
  ].join('; ')
}

const baseHeaders = {
  // Fonts load in CORS mode from the sandboxed (opaque-origin) frame.
  'access-control-allow-origin': '*',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-cache'
}

function reply(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: { ...baseHeaders, 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': "default-src 'none'; sandbox" }
  })
}

// Whether a relative path may be served: inside a library, or one of the lone cards.
export function inSite(site: DesignSite, rel: string): string | null {
  const norm = (p: string) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p)
  const target = norm(rel)
  if (site.files.some((f) => norm(f) === target)) return ''
  return site.libraries.find((lib) => lib && target.startsWith(norm(lib) + '/')) ?? null
}

export async function serveDesignRequest(request: Request, sources: DesignServeSources): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return reply(405, 'Method not allowed')
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return reply(400, 'Bad URL')
  }
  const site = url.host.startsWith(DESIGN_HOST_PREFIX) ? await sources.site(url.host) : null
  if (!site) return reply(404, 'Unknown project')
  try {
    const rel = relFromSegments(url.pathname.split('/').slice(1), DESIGN_EXTENSIONS)
    const library = inSite(site, rel)
    if (library === null) throw new GuardError('Not part of the design system', 403)
    // Inside the project (no symlink escapes)...
    const { full, size } = await resolveInProject(site.root, rel)
    // ...and, following links, still inside its library.
    if (library) await resolveInProject(path.join(site.root, ...library.split('/')), rel.slice(library.length + 1))
    if (size > MAX_DESIGN_BYTES) throw new GuardError('Too large', 413)
    const data = await fs.promises.readFile(full)
    const ext = extOf(rel)
    const page = ext === 'html' || ext === 'htm' || ext === 'svg'
    return new Response(request.method === 'HEAD' ? null : (data as unknown as BodyInit), {
      status: 200,
      headers: {
        ...baseHeaders,
        'content-type': DESIGN_MIME[ext] ?? 'application/octet-stream',
        'content-length': String(data.length),
        'content-security-policy': page ? previewCsp(`${url.protocol}//${url.host}`) : "default-src 'none'; sandbox"
      }
    })
  } catch (error) {
    if (error instanceof GuardError) return reply(error.status, error.message)
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return reply(404, 'Not found')
    return reply(500, 'Could not read the file')
  }
}
