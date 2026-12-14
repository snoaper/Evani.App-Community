// "What to check" on a card: the files a ready-to-check card (or a question
// that refers to something made on this computer) asks you to look at or
// listen to, each with Open / Show in folder, plus Open folder for the lot.
// Which files: src/main/cardFiles.ts. Shown by src/renderer/src/components/CardFiles.tsx.
// Plain data and small helpers, shared by the main process and the window. The file-name
// facts it shares with the Open buttons under an agent's steps are in src/shared/fileKinds.ts.

import { INLINE_IMAGE_EXTENSIONS, INLINE_VIDEO_EXTENSIONS, NEVER_OPEN_EXTENSIONS, PAGE_EXTENSIONS, extOfFile } from './fileKinds'

//   video / audio   played on the card (a small player) when the format plays here
//   image           pictures the window can draw open in the same viewer as the Open buttons
//                   in the conversation; the rest (and models) in the Viewer tab, else the system app
//   model           opened in the Viewer tab (when the Viewer lists it), else the system app
//   web / pdf / doc opened with the system's default app
//   text            notes, subtitles, logs: only offered when the report names them
//   code            source and config: only when nothing else was made
export type CardFileKind = 'video' | 'audio' | 'image' | 'model' | 'web' | 'pdf' | 'doc' | 'text' | 'code'

export interface CardFile {
  path: string // relative to the project folder, forward slashes
  name: string // its file name
  folder: string // its folder, relative to the project folder ('' = the project folder itself)
  kind: CardFileKind
  size: number // bytes
  duration?: number // seconds (audio and video, when it could be measured cheaply)
  mentioned?: boolean // the report or the card names it
  viewer?: boolean // opens in the Viewer tab
}

export interface CardFiles {
  files: CardFile[] // best first; the card shows the first few and "+N more"
  folder: string // the folder they share, relative to the project ('' = the project folder)
  // The helper's own copy of the project (a git worktree) it made them in, when its change wasn't in the project
  // folder yet; each open looks there first while it lasts (src/main/cardTargetCore.ts). Never shown on the card.
  copy?: string
}

export const CARD_FILES_SHOWN = 6
export const CARD_FILES_KEPT = 30

const KINDS: Record<CardFileKind, string[]> = {
  video: [...INLINE_VIDEO_EXTENSIONS, 'mkv', 'avi', 'm4v', 'wmv'],
  audio: ['mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'flac', 'aac', 'wma', 'mid', 'midi'],
  image: [...INLINE_IMAGE_EXTENSIONS, 'bmp', 'avif', 'tga', 'tif', 'tiff', 'hdr', 'exr', 'ktx2', 'psd', 'ico'],
  model: ['glb', 'gltf', 'fbx', 'obj', 'stl', 'ply', 'blend', '3mf', 'usdz'],
  web: PAGE_EXTENSIONS,
  pdf: ['pdf'],
  doc: ['docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt', 'odt', 'ods', 'odp', 'rtf', 'epub', 'csv'],
  text: ['md', 'txt', 'srt', 'vtt', 'ass', 'ssa', 'lrc', 'log'],
  code: []
}

const KIND_OF = new Map<string, CardFileKind>()
for (const [kind, exts] of Object.entries(KINDS) as [CardFileKind, string[]][]) for (const e of exts) KIND_OF.set(e, kind)

export const extOfName = extOfFile

export const cardFileKind = (file: string): CardFileKind => KIND_OF.get(extOfName(file)) ?? 'code'

// What you'd want to look at: everything but notes/logs and code.
export const isPrimaryKind = (kind: CardFileKind) => kind !== 'text' && kind !== 'code'

// The order kinds are listed in.
export const KIND_ORDER: CardFileKind[] = ['video', 'audio', 'image', 'model', 'web', 'pdf', 'doc', 'text', 'code']

// Files that may be opened with the system's default app: documents and media
// only. Anything that runs (exe, bat, cmd, ps1, lnk, js, vbs, msi, py, sh, hta,
// scr, macro-enabled Office files...) is never opened, only shown in its folder.
export const OPEN_EXTENSIONS = new Set([...KINDS.video, ...KINDS.audio, ...KINDS.image, ...KINDS.model, ...KINDS.web, ...KINDS.pdf, ...KINDS.doc, ...KINDS.text, 'json'])
export const canOpenFile = (file: string) => OPEN_EXTENSIONS.has(extOfName(file)) && !NEVER_OPEN_EXTENSIONS.has(extOfName(file))

// Played on the card by Evani.App's own player (what Chromium plays).
export const PLAYABLE_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'mp4', 'webm', 'flac'])
export const canPlayFile = (file: string) => PLAYABLE_EXTENSIONS.has(extOfName(file))

// "output/karaoke" for a folder inside the project, "the project folder" for the folder itself.
export function folderLabel(folder: string): string {
  const f = folder.replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '')
  return f || 'the project folder'
}

// The folder that holds them all (relative, forward slashes; '' = the project folder).
export function commonFolder(paths: readonly string[]): string {
  if (!paths.length) return ''
  const dirs = paths.map((p) => p.replace(/\\/g, '/').split('/').slice(0, -1))
  const first = dirs[0]
  let n = first.length
  for (const d of dirs) {
    let i = 0
    while (i < n && i < d.length && d[i].toLowerCase() === first[i].toLowerCase()) i++
    n = i
  }
  return first.slice(0, n).join('/')
}

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

export function formatDuration(seconds: number | undefined): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return ''
  const s = Math.round(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

// One line under its name: "output · 61 MB · 3:44".
export function cardFileDetail(f: CardFile): string {
  return [folderLabel(f.folder), formatSize(f.size), formatDuration(f.duration)].filter(Boolean).join(' · ')
}

const KIND_WORDS: Record<CardFileKind, [string, string]> = {
  video: ['video', 'videos'],
  audio: ['audio file', 'audio files'],
  image: ['picture', 'pictures'],
  model: ['3D model', '3D models'],
  web: ['web page', 'web pages'],
  pdf: ['PDF', 'PDFs'],
  doc: ['document', 'documents'],
  text: ['text file', 'text files'],
  code: ['file', 'files']
}

// For the plain-words rewrite: the files as it should name them (short).
export function cardFilesForPrompt(c: CardFiles | undefined, shown = CARD_FILES_SHOWN): string {
  if (!c?.files.length) return ''
  const lines = c.files.slice(0, shown).map((f) => `- ${f.name} (${KIND_WORDS[f.kind][0]}${f.folder ? `, in ${f.folder}` : ''})`)
  const more = c.files.length > shown ? `\n(and ${c.files.length - shown} more)` : ''
  return `Files to check (the card lists them with Open buttons; they are in ${folderLabel(c.folder)}):\n${lines.join('\n')}${more}`
}

// "2 videos, 4 audio files" for a summary line.
export function kindSummary(files: readonly CardFile[]): string {
  const counts = new Map<CardFileKind, number>()
  for (const f of files) counts.set(f.kind, (counts.get(f.kind) ?? 0) + 1)
  return KIND_ORDER.filter((k) => counts.has(k))
    .map((k) => `${counts.get(k)} ${KIND_WORDS[k][counts.get(k) === 1 ? 0 : 1]}`)
    .join(', ')
}
