// The standard Evani loading screen every web biome shows while it loads: the
// Evani logo dropping in (the home page's spring), a progress bar, the biome's
// title and its creator's @handle. One file, platform/site/evani-loader.js,
// downloadable from https://evani.app/evani-loader.js; only its title line is
// edited. The handle is never typed: the server sets it when it plays the demo
// (server/src/demo.ts, window.EVANI_DEMO.creator).
//
// The upload check (uploadRules.ts, "loader-missing" and "loader-title") reads a
// web biome's demo page with these helpers. No Node imports: the window's bundle uses it too.

export const LOADER_FILE = 'evani-loader.js'
export const LOADER_MARK = 'evani-loader v1' // in the file's first comment
export const LOADER_PLACEHOLDER = 'Your Playground Title'
const OLD_LOADER_PLACEHOLDER = 'Your Biome Title' // loading screens downloaded before the rename
export const LOADER_URL = 'https://evani.app/evani-loader.js'
export const LOADER_PAGE = 'https://evani.app/loader'
export const LOADER_TAG = `<script src="${LOADER_FILE}"></script>`

// What the uploading AI (and a person) does, in one line.
export const LOADER_STEPS = `Download the Evani loading screen (${LOADER_URL}) into the playground folder next to its demo page, change only its title line (var EVANI_BIOME_TITLE = '…') to the playground’s name, and make ${LOADER_TAG} the first script inside <head>. The @handle is filled in by evani.app; never type it.`
export const LOADER_RULE = `Every playground that runs in a web page shows the Evani loading screen (the Evani logo dropping in, a progress bar, its title and the creator’s @handle) while it loads, and has to have it installed before it is uploaded: ${LOADER_STEPS}`

// The title set on the EVANI_BIOME_TITLE line, or null when there is no such line.
const TITLE_LINE = /\bvar\s+EVANI_BIOME_TITLE\s*=\s*(['"])((?:\\.|(?!\1)[^\\\r\n])*)\1/
export function loaderTitleOf(source: string): string | null {
  const m = TITLE_LINE.exec(source)
  if (!m) return null
  return m[2].replace(/\\(.)/g, '$1').trim()
}

// The loader's source with the title set (the template, filled in). Quotes and backslashes are escaped.
export function withLoaderTitle(source: string, title: string): string {
  const safe = title.replace(/[\r\n]+/g, ' ').trim().replace(/\\/g, '\\\\').replace(/'/g, "\\'")
  return source.replace(TITLE_LINE, `var EVANI_BIOME_TITLE = '${safe}'`)
}

export const isLoaderSource = (source: string): boolean => source.slice(0, 400).includes(LOADER_MARK) && loaderTitleOf(source) !== null

// The <script src> of every script that runs on a page, in order (inline scripts as '').
// Import maps and data blocks (JSON, templates) don't run, so they don't count.
const SCRIPT_TAG = /<script\b([^>]*)>/gi
const SRC_ATTR = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
const TYPE_ATTR = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
const RUNS = /^(module|(text|application)\/(java|ecma)script)$/i
export function pageScripts(html: string): string[] {
  const out: string[] = []
  const text = html.replace(/<!--[\s\S]*?-->/g, '')
  SCRIPT_TAG.lastIndex = 0
  for (let m = SCRIPT_TAG.exec(text); m; m = SCRIPT_TAG.exec(text)) {
    const type = TYPE_ATTR.exec(m[1])
    const t = type ? (type[1] ?? type[2] ?? type[3] ?? '').trim() : ''
    if (t && !RUNS.test(t)) continue
    const src = SRC_ATTR.exec(m[1])
    out.push(src ? (src[1] ?? src[2] ?? src[3] ?? '').trim() : '')
  }
  return out
}

const isLoaderSrc = (src: string): boolean => {
  const clean = src.split(/[?#]/)[0]
  return clean === LOADER_FILE || clean.endsWith(`/${LOADER_FILE}`)
}

export type LoaderProblem = { code: 'loader-missing' | 'loader-title'; detail: string }

// Checks a web biome's demo page. `pagePath` is the page's path in the folder
// ("index.html", "play/index.html"); `read` gives a file's text by its path in
// the folder (or null when it isn't there).
export function checkLoader(pagePath: string, html: string, read: (path: string) => string | null): LoaderProblem | null {
  const scripts = pageScripts(html)
  const at = scripts.findIndex(isLoaderSrc)
  if (at < 0) return { code: 'loader-missing', detail: `${pagePath} doesn’t load ${LOADER_FILE}` }
  const src = scripts[at].split(/[?#]/)[0]
  if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(src)) return { code: 'loader-missing', detail: `${pagePath} loads ${LOADER_FILE} from the internet instead of from the folder` }
  const dir = pagePath.includes('/') ? pagePath.slice(0, pagePath.lastIndexOf('/') + 1) : ''
  const parts: string[] = []
  for (const p of (src.startsWith('/') ? src.slice(1) : dir + src).split('/')) {
    if (!p || p === '.') continue
    if (p === '..') parts.pop()
    else parts.push(p)
  }
  const where = parts.join('/')
  const source = read(where)
  if (source === null) return { code: 'loader-missing', detail: `${where} isn’t in the folder` }
  if (!isLoaderSource(source)) return { code: 'loader-missing', detail: `${where} isn’t the Evani loading screen (download it again from ${LOADER_URL})` }
  if (at > 0) return { code: 'loader-missing', detail: `${pagePath} loads another script before ${LOADER_FILE}, so the loading screen shows late` }
  const title = loaderTitleOf(source) ?? ''
  if (!title || title === LOADER_PLACEHOLDER || title === OLD_LOADER_PLACEHOLDER) return { code: 'loader-title', detail: title ? `it still says “${title}”` : 'it is empty' }
  return null
}
