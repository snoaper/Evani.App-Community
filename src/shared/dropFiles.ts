// Files dragged in from Windows Explorer: which become pictures Claude can see,
// which are passed on by their path, and the little "chips" the prompt engineer
// card shows under its Additional info box. Pure, so the tests can load it.

import type { ImageAttachment } from './types'

// A dropped file as the window sees it (path from webUtils.getPathForFile).
export interface DroppedFile {
  name: string
  path: string
  type: string // the browser's guess at the media type, '' when unknown
}

// A file chip on the card. Pictures carry their data so they go as pictures.
export interface FileChip {
  path: string
  name: string
  image?: ImageAttachment
}

// The picture types Claude accepts. Anything else (svg, bmp, pdf...) goes by path.
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
const IMAGE_EXT: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }

// The media type to send a dropped file as, or '' when it isn't a picture Claude takes.
export function imageTypeOf(file: Pick<DroppedFile, 'name' | 'type'>): string {
  const type = file.type.toLowerCase()
  if (IMAGE_TYPES.includes(type)) return type
  if (type && type.startsWith('image/')) return ''
  return IMAGE_EXT[file.name.toLowerCase().split('.').pop() ?? ''] ?? ''
}

export function splitDropped(files: DroppedFile[]): { images: (DroppedFile & { mediaType: string })[]; others: DroppedFile[] } {
  const images: (DroppedFile & { mediaType: string })[] = []
  const others: DroppedFile[] = []
  for (const f of files) {
    const mediaType = imageTypeOf(f)
    if (mediaType) images.push({ ...f, mediaType })
    else others.push(f)
  }
  return { images, others }
}

// "Attached file: <path>" lines for the orchestrator (it reads files by path).
export function pathLines(paths: string[]): string {
  return paths.filter(Boolean).map((p) => `Attached file: ${p}`).join('\n')
}

// Add path lines to the end of a message draft, skipping paths already in it.
export function addPathsToDraft(draft: string, paths: string[]): string {
  const fresh = [...new Set(paths.filter((p) => p && !draft.includes(p)))]
  if (!fresh.length) return draft
  const lines = pathLines(fresh)
  return draft.trim() ? `${draft.replace(/\s+$/, '')}\n${lines}` : lines
}

// Add dropped files to the chips, once per path.
export function addChips(chips: FileChip[] | undefined, added: FileChip[]): FileChip[] {
  const out = [...(chips ?? [])]
  for (const c of added) if (c.path && !out.some((o) => o.path === c.path)) out.push(c)
  return out
}

// What the chips add to "Additional info": every file by path (pictures also travel as pictures).
export function chipsText(chips: FileChip[] | undefined): string {
  return pathLines((chips ?? []).map((c) => c.path))
}

// The pictures among the chips, to send like chat attachments.
export function chipImages(chips: FileChip[] | undefined): ImageAttachment[] {
  return (chips ?? []).flatMap((c) => (c.image ? [c.image] : []))
}

// Chips arriving from the window, checked: at most 10, real strings, pictures of a type Claude takes.
export function cleanChips(raw: unknown): FileChip[] {
  if (!Array.isArray(raw)) return []
  const out: FileChip[] = []
  for (const c of raw) {
    if (!c || typeof c.path !== 'string' || !c.path) continue
    const chip: FileChip = { path: c.path, name: typeof c.name === 'string' && c.name ? c.name : c.path }
    const img = c.image
    if (img && typeof img.data === 'string' && IMAGE_TYPES.includes(img.mediaType)) chip.image = { mediaType: img.mediaType, data: img.data }
    out.push(chip)
    if (out.length >= 10) break
  }
  return out
}

// Only real files being dragged (not selected text or a link).
export function hasFiles(types: ArrayLike<string> | undefined): boolean {
  return !!types && Array.prototype.includes.call(types, 'Files')
}
