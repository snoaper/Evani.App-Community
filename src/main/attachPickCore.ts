// The + button's file picker and the check for files dropped on a box, Electron-free
// (attachPick.ts wires it to the native dialog and the disk).
//
// Every file is sorted by fs.stat (its size and whether it is a file or folder) and
// its name alone (src/shared/attachRule.ts): a picture of at most 5 MB goes inline,
// everything else is linked by its path. A linked file or folder is never read,
// copied or opened here; only an inline picture (5 MB or less) is read, and only
// when the picker asks for its bytes, so a 10 GB file costs one stat call.

import path from 'node:path'
import { attachMode, inlineTypeOf, MAX_INLINE_BYTES, type AttachItem, type StatLike } from '../shared/attachRule'

export interface AttachDeps {
  stat(file: string): Promise<StatLike>
  // At most `limit` bytes of the file (only ever called for an inline picture).
  readUpTo(file: string, limit: number): Promise<Buffer>
  showOpen(options: { title: string; properties: string[] }): Promise<{ canceled: boolean; filePaths: string[] }>
}

// At most this many paths in one go (a drop of a whole folder's files is still a reasonable list).
export const MAX_PATHS = 200

function plain(e: unknown): string {
  const code = (e as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT') return 'It couldn’t be found.'
  if (code === 'EACCES' || code === 'EPERM') return 'Windows wouldn’t let Evani.App look at it.'
  return 'It couldn’t be checked.'
}

// Sort the paths. `withData`: also read the bytes of the inline pictures (the picker; a dropped file's own bytes are already in the window).
export async function classifyPaths(paths: unknown, deps: Pick<AttachDeps, 'stat' | 'readUpTo'>, withData = false): Promise<AttachItem[]> {
  const list = (Array.isArray(paths) ? paths : []).filter((p): p is string => typeof p === 'string' && !!p && path.isAbsolute(p)).slice(0, MAX_PATHS)
  const out: AttachItem[] = []
  for (const file of list) {
    const name = path.basename(file) || file
    try {
      const st = await deps.stat(file)
      if (attachMode(name, st) === 'inline') {
        const item: AttachItem = { kind: 'inline', path: file, name, size: st.size, mediaType: inlineTypeOf(name) }
        if (withData) {
          const bytes = await deps.readUpTo(file, MAX_INLINE_BYTES + 1)
          // It grew after the check: now it is a big file, so link it.
          if (bytes.length > MAX_INLINE_BYTES) {
            out.push({ kind: 'reference', path: file, name, size: Math.max(st.size, bytes.length) })
            continue
          }
          item.data = bytes.toString('base64')
        }
        out.push(item)
      } else {
        out.push({ kind: 'reference', path: file, name, size: st.isDirectory() ? 0 : st.size, ...(st.isDirectory() ? { dir: true } : {}) })
      }
    } catch (e) {
      out.push({ kind: 'missing', path: file, name, error: plain(e) })
    }
  }
  return out
}

// The + button: Windows' own Open box with every file shown ("All Files", *.*; no filter, so files with no extension or an unknown one are there too), then the picks sorted.
export async function pickAttachments(deps: AttachDeps): Promise<AttachItem[]> {
  const r = await deps.showOpen({ title: 'Attach files', properties: ['openFile', 'multiSelections'] })
  if (r.canceled || !r.filePaths.length) return []
  return classifyPaths(r.filePaths, deps, true)
}
