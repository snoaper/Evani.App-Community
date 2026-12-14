// What the user can look at before they click Publish on an Evani library card
// (EvaniPublishAsk.tsx; main side: src/main/evaniPreviewCore.ts). Pure, so tests
// run it (tests/evaniPreview.test.mjs).
//
//   web    the item folder has a page to open: an index.html at the top or in
//          demo/ or examples/, or the page evani.json names ("demo", "preview"
//          or "live"). Evani.App serves the folder on this computer only and the
//          card's Preview opens it in the Browser tab.
//   files  no page, but a preview picture (preview.png) and/or a README: the card
//          shows them right in itself.
//   none   neither: the card says so plainly and points at the folder.
//
// Looking never uploads or changes anything.

export type PreviewTarget =
  | { kind: 'web'; entry: string; because: string } // entry: the page's path inside the folder, "/" separated
  | { kind: 'files'; image?: string; readme?: string }
  | { kind: 'none' }

// What the card and the tool answer carry (the address is filled in once the folder is being served).
export interface EvaniPreviewCard {
  kind: PreviewTarget['kind']
  entry?: string // web: the page inside the folder
  url?: string // web: http://127.0.0.1:PORT/... (while the card waits)
  image?: string // files: the picture's path
  readme?: string // files: the README's path
  because?: string // web: where the page was found
}

// What the card shows for `files` (EVANI_PREVIEW_INFO channel): the picture inline and the README's start.
export interface EvaniPreviewInfo {
  kind: PreviewTarget['kind']
  url?: string
  imageUrl?: string // a data: address of the picture (small ones only)
  readme?: string // the README's first lines, plain text
  readmeMore?: boolean // there is more in the file
  error?: string // why a page preview could not start
}

export const PREVIEW_README_CHARS = 2400
export const PREVIEW_IMAGE_BYTES = 1_500_000

const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '')
const isPage = (p: string) => /\.html?$/i.test(p)
const depth = (p: string) => p.split('/').length

// A "demo" value from evani.json: a page, or a folder with an index.html in it.
function fromManifest(paths: string[], manifest: unknown): { entry: string; because: string } | null {
  if (!manifest || typeof manifest !== 'object') return null
  const m = manifest as Record<string, unknown>
  for (const key of ['demo', 'preview', 'live']) {
    const v = m[key]
    if (typeof v !== 'string' || !v.trim() || /^[a-z][a-z0-9+.-]*:/i.test(v.trim()) || v.includes('..')) continue
    const rel = norm(v.trim()).replace(/^\/+/, '').replace(/\/+$/, '')
    const hit = paths.find((p) => p.toLowerCase() === rel.toLowerCase() && isPage(p)) ?? paths.find((p) => p.toLowerCase() === `${rel.toLowerCase()}/index.html`)
    if (hit) return { entry: hit, because: `evani.json names it (${key})` }
  }
  return null
}

// The page to open, if the item has one.
export function webEntry(paths: string[], manifest?: unknown): { entry: string; because: string } | null {
  const list = paths.map(norm).filter((p) => !p.split('/').some((s) => s.startsWith('.') || s.toLowerCase() === 'node_modules'))
  const named = fromManifest(list, manifest)
  if (named) return named
  const lower = new Map(list.map((p) => [p.toLowerCase(), p]))
  if (lower.has('index.html')) return { entry: lower.get('index.html')!, because: 'index.html at the top of the folder' }
  for (const dir of ['demo', 'demos', 'example', 'examples']) {
    const direct = lower.get(`${dir}/index.html`)
    if (direct) return { entry: direct, because: `index.html in ${dir}/` }
  }
  // examples/<name>/index.html (the engines' own layout): the first by name.
  const nested = list
    .filter((p) => /^(demos?|examples?)\/[^/]+\/index\.html$/i.test(p))
    .sort((a, b) => depth(a) - depth(b) || a.localeCompare(b))[0]
  if (nested) return { entry: nested, because: `index.html in ${nested.split('/').slice(0, 2).join('/')}/` }
  // A single page at the top, e.g. viewer.html.
  const top = list.filter((p) => !p.includes('/') && isPage(p))
  if (top.length === 1) return { entry: top[0], because: `${top[0]} at the top of the folder` }
  return null
}

// Picks what to show before publishing, from the folder's file paths (and evani.json, if any).
export function pickPreviewTarget(paths: string[], manifest?: unknown): PreviewTarget {
  const web = webEntry(paths, manifest)
  if (web) return { kind: 'web', ...web }
  const list = paths.map(norm)
  const image = list.find((p) => /^preview\.(png|jpe?g|webp)$/i.test(p))
  const readme = list.find((p) => /^readme(\.(md|markdown|txt))?$/i.test(p))
  if (image || readme) return { kind: 'files', ...(image ? { image } : {}), ...(readme ? { readme } : {}) }
  return { kind: 'none' }
}

// The address of a page: the server's root plus the page's path ("index.html" at the top is just the root).
export function previewPageUrl(root: string, entry: string): string {
  const base = root.endsWith('/') ? root : `${root}/`
  if (/^index\.html?$/i.test(entry)) return base
  const parts = entry.split('/')
  if (/^index\.html?$/i.test(parts[parts.length - 1])) parts.pop()
  return base + parts.map(encodeURIComponent).join('/') + (parts.length !== entry.split('/').length ? '/' : '')
}

// One plain line for Claude's tool answer.
export function previewToolLine(p: EvaniPreviewCard | undefined): string {
  if (!p || p.kind === 'none') return 'Nothing to preview in a browser: there is no page and no README or preview picture, so tell the user what to look at and where (the folder in the Files tab) before they decide.'
  if (p.kind === 'files') return 'No web page in it, so no address: the card itself shows its preview picture and README. Tell the user to look at the card (and name the folder) before they decide.'
  if (!p.url) return 'It has a web page, but the local preview did not start just now; the card’s Preview button tries again when the user clicks it. Don’t give an address until it is working.'
  return `Preview address: ${p.url} (a local copy of the folder, only for this card). Repeat it in your reply so the user can open it in the Browser tab before they click Publish: "open ${p.url} in the Browser tab". Previewing uploads nothing.`
}

// The card's words for what Preview shows.
export function previewButtonTitle(p: EvaniPreviewCard): string {
  if (p.kind === 'web') return 'Open the item’s demo page in the Browser tab (a local copy; nothing is uploaded)'
  return 'Show the item’s preview picture and README here'
}
