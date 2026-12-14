// What happens to a file attached to a message (the + picker, or a file dropped
// on a box): link everything except small pictures.
//
//   inline    a picture (PNG, JPEG, GIF or WebP by its file name) of at most 5 MB:
//             it goes inside the message, as pictures always have (imageAttach.ts).
//   reference everything else (bigger pictures, every other kind of file, files with
//             no extension or an unknown one, folders): the message names the file's
//             full path and the agent opens it itself. Nothing is copied or read.
//
// The decision uses the file's size and kind from the disk (fs.stat) and its name
// only; never its contents. Pure, so the tests can load it. No runtime imports.

import { IMAGE_TYPES, pictureType } from './imageAttach'

// A picture bigger than this is linked, not put in the message (the user's choice).
export const MAX_INLINE_BYTES = 5 * 1024 * 1024
// Linked files and folders on one message.
export const MAX_REFERENCES = 20

// What fs.stat says (fs.Stats has these as methods).
export interface StatLike {
  size: number
  isFile(): boolean
  isDirectory(): boolean
}

export type AttachMode = 'inline' | 'reference'

// A file or folder that goes by its path. `dir` marks a folder.
export interface FileRef {
  path: string
  name: string
  size: number
  dir?: boolean
}

// The media type a file would be sent as when inlined, from its name alone ('' when it isn't a picture).
// A name with no dot has no extension at all (pictureType alone would take a file called just "png" for a PNG).
export const inlineTypeOf = (name: string): string => (name.includes('.') ? pictureType({ name, type: '' }) : '')

// Inline only a real file that is a picture by name, not empty and at most 5 MB (inclusive). Everything else is linked.
export function attachMode(name: string, stat: Pick<StatLike, 'size'> & Partial<Pick<StatLike, 'isFile' | 'isDirectory'>>): AttachMode {
  if (stat.isDirectory?.()) return 'reference'
  if (stat.isFile && !stat.isFile()) return 'reference'
  if (!(stat.size > 0) || stat.size > MAX_INLINE_BYTES) return 'reference'
  return IMAGE_TYPES.includes(inlineTypeOf(name)) ? 'inline' : 'reference'
}

// "4.0 GB", "812 KB": sizes for the chip and the message line (byteSize.ts).
import { formatBytes } from './byteSize'
export { formatBytes }

// One line of the message for a linked file: the agent reads the path from it.
export function referenceLine(ref: Pick<FileRef, 'path' | 'size' | 'dir'>): string {
  return ref.dir ? `Attached folder (not copied; open it from its location): ${ref.path}` : `Attached file (not copied; open it from its location): ${ref.path} (${formatBytes(ref.size)})`
}

// The lines for all the linked files, to go at the end of the message ('' when none).
export const referenceLines = (refs: FileRef[] | undefined): string => (refs ?? []).filter((r) => r.path).map(referenceLine).join('\n')

// Add the linked files' lines after the words, skipping a path already named in them.
export function withReferences(text: string, refs: FileRef[] | undefined): string {
  const fresh = (refs ?? []).filter((r) => r.path && !text.includes(r.path))
  const lines = referenceLines(fresh)
  if (!lines) return text
  return text.trim() ? `${text.replace(/\s+$/, '')}\n${lines}` : lines
}

// Linked files being added, once per path and up to the limit. `dropped` counts what didn't fit.
export function addRefs(have: FileRef[], added: FileRef[], max = MAX_REFERENCES): { list: FileRef[]; dropped: number } {
  const list = [...have]
  let dropped = 0
  for (const r of added) {
    if (!r.path || list.some((o) => o.path.toLowerCase() === r.path.toLowerCase())) continue
    if (list.length >= max) dropped++
    else list.push(r)
  }
  return { list, dropped }
}

// What the main process answers for a path (attachPickCore.ts), after fs.stat only.
export type AttachItem =
  | { kind: 'inline'; path: string; name: string; size: number; mediaType: string; data?: string } // data: base64, only when asked and only for an inline picture
  | { kind: 'reference'; path: string; name: string; size: number; dir?: boolean }
  | { kind: 'missing'; path: string; name: string; error: string }

// Answers from the main process, checked (it's an IPC boundary).
export function cleanAttachItems(raw: unknown): AttachItem[] {
  if (!Array.isArray(raw)) return []
  const out: AttachItem[] = []
  for (const r of raw) {
    if (!r || typeof r.path !== 'string' || !r.path) continue
    const name = typeof r.name === 'string' && r.name ? r.name : r.path
    const size = typeof r.size === 'number' && r.size >= 0 ? r.size : 0
    if (r.kind === 'inline' && typeof r.mediaType === 'string' && IMAGE_TYPES.includes(r.mediaType)) out.push({ kind: 'inline', path: r.path, name, size, mediaType: r.mediaType, ...(typeof r.data === 'string' ? { data: r.data } : {}) })
    else if (r.kind === 'reference') out.push({ kind: 'reference', path: r.path, name, size, ...(r.dir ? { dir: true } : {}) })
    else if (r.kind === 'missing') out.push({ kind: 'missing', path: r.path, name, error: typeof r.error === 'string' ? r.error : 'It couldn’t be found.' })
  }
  return out
}
