// Bundling related changes in the Git tab into one row each, so a project
// with thousands of pending files shows a dozen or so rows instead.
//
// Three ways to bundle:
//   folder  a folder (or subtree) of changes: "src/game/ — 412 files"
//   type    by kind of file: images, audio, video, build output, source...
//   batch   changes made together (no gap of more than 30 minutes)
// "auto" tries all three and picks the one with the fewest meaningful rows.
// A group expands into the same kind of rows for its own files, one level
// deeper each time, ending in plain file lists.

import type { GitFile } from '../../shared/types'

export type GroupBy = 'auto' | 'folder' | 'type' | 'batch' | 'none'
type Split = 'folder' | 'type' | 'batch'

export interface FileItem {
  kind: 'file'
  key: string // the file's path
  file: GitFile
}

export interface GroupItem {
  kind: 'group'
  key: string // stable across refreshes, unique within the list
  how: Split | 'files'
  label: string
  base: string // the folder its files share, e.g. "src/game/" ('' for the top)
  files: GitFile[]
  newest?: number
  oldest?: number
  counts: { M: number; U: number; D: number }
  used: Split[] // bundlings already applied above, so expanding goes deeper
}

export type Item = FileItem | GroupItem

// At most this many rows per level (roughly), when bundling by folder.
const BUDGET = 16
// Lists this short are shown file by file.
const SMALL = 8
// Changes further apart than this start a new batch.
const BATCH_GAP = 30 * 60 * 1000

// ---- Facts about one change ----

export const isDeleted = (f: GitFile) => f.index === 'D' || f.workingDir === 'D'
// When the change appeared: the file's last edit, or when it was deleted.
export const changedAt = (f: GitFile) => f.modifiedAt ?? f.deletedAt
export const changeLetter = (f: GitFile): 'M' | 'U' | 'D' =>
  isDeleted(f) ? 'D' : f.workingDir === '?' || f.index === 'A' || f.index === '?' ? 'U' : 'M'

type FileType = 'image' | 'audio' | 'video' | 'generated' | 'data' | 'docs' | 'source'

const TYPE_LABELS: Record<FileType, string> = {
  image: 'Images',
  audio: 'Audio',
  video: 'Video',
  generated: 'Build output and caches',
  data: 'Data and config',
  docs: 'Docs',
  source: 'Code and other files'
}

const EXT_TYPES: Record<string, FileType> = {}
const addExts = (type: FileType, exts: string) => exts.split(' ').forEach((e) => (EXT_TYPES[e] = type))
addExts('image', 'png jpg jpeg gif webp svg avif bmp ico tif tiff heic psd')
addExts('audio', 'mp3 wav ogg flac m4a aac opus')
addExts('video', 'mp4 mov webm mkv avi m4v')
addExts('data', 'json jsonl yaml yml toml ini csv tsv xml lock env')
addExts('docs', 'md mdx txt pdf docx rtf')
addExts('generated', 'map log tmp bak pyc')

// Folders that usually hold build output, dependencies or caches.
export const GENERATED_DIRS = new Set([
  'node_modules', 'dist', 'out', 'build', '.cache', 'cache', 'coverage', '.next', '.nuxt', '.turbo',
  '.parcel-cache', '.vite', '.svelte-kit', 'target', '__pycache__', '.pytest_cache', '.venv', 'venv', '.gradle', 'obj', 'tmp', '.tmp'
])
// Folder names that usually hold generated media (renders, frames, captures).
const MEDIA_DIR = /^(generated|renders?|frames|outputs?|exports?|screenshots|captures|recordings|thumbnails|thumbs)$/i

export function fileType(p: string): FileType {
  const parts = p.replace(/\/$/, '').split('/')
  if (parts.slice(0, -1).some((s) => GENERATED_DIRS.has(s))) return 'generated'
  const name = parts[parts.length - 1]
  if (/\.min\.(js|css)$/i.test(name)) return 'generated'
  const dot = name.lastIndexOf('.')
  return (dot > 0 && EXT_TYPES[name.slice(dot + 1).toLowerCase()]) || 'source'
}
const isMedia = (t: FileType) => t === 'image' || t === 'audio' || t === 'video'

function summarize(files: GitFile[]) {
  let newest: number | undefined
  let oldest: number | undefined
  const counts = { M: 0, U: 0, D: 0 }
  for (const f of files) {
    counts[changeLetter(f)]++
    const t = changedAt(f)
    if (t === undefined) continue
    if (newest === undefined || t > newest) newest = t
    if (oldest === undefined || t < oldest) oldest = t
  }
  return { newest, oldest, counts }
}

const dirOf = (p: string) => {
  const clean = p.replace(/\/$/, '')
  const i = clean.lastIndexOf('/')
  return i < 0 ? '' : clean.slice(0, i + 1)
}
const rel = (prefix: string, base: string) => prefix.slice(base.length) || prefix

function makeGroup(key: string, how: GroupItem['how'], label: string, base: string, files: GitFile[], used: Split[]): GroupItem {
  return { kind: 'group', key, how, label, base, files, used, ...summarize(files) }
}
const fileItem = (f: GitFile): FileItem => ({ kind: 'file', key: f.path, file: f })

// ---- By type, by batch ----

function byType(files: GitFile[], keyBase: string, where: string, base: string, used: Split[]): Item[] {
  const buckets = new Map<FileType, GitFile[]>()
  for (const f of files) {
    const t = fileType(f.path)
    if (!buckets.has(t)) buckets.set(t, [])
    buckets.get(t)!.push(f)
  }
  const out: Item[] = []
  for (const [type, list] of buckets) {
    if (list.length < 5) out.push(...list.map(fileItem))
    else out.push(makeGroup(`${keyBase}|type:${type}`, 'type', where ? `${TYPE_LABELS[type]} in ${where}` : TYPE_LABELS[type], base, list, [...used, 'type']))
  }
  return out
}

function batches(files: GitFile[]): GitFile[][] {
  const dated = files.filter((f) => changedAt(f) !== undefined).sort((a, b) => changedAt(a)! - changedAt(b)!)
  const out: GitFile[][] = []
  let last = -Infinity
  for (const f of dated) {
    const t = changedAt(f)!
    if (t - last > BATCH_GAP) out.push([])
    out[out.length - 1].push(f)
    last = t
  }
  const undated = files.filter((f) => changedAt(f) === undefined)
  if (undated.length) out.push(undated)
  return out
}

function batchLabel(files: GitFile[]): string {
  const { newest, oldest } = summarize(files)
  if (oldest === undefined || newest === undefined) return 'Changed at an unknown time'
  const day = (t: number) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
  const time = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  if (day(oldest) !== day(newest)) return `Changed ${day(oldest)} – ${day(newest)}`
  return oldest === newest || time(oldest) === time(newest) ? `Changed ${day(oldest)}, ${time(oldest)}` : `Changed ${day(oldest)}, ${time(oldest)}–${time(newest)}`
}

function byBatch(files: GitFile[], keyBase: string, base: string, used: Split[]): Item[] {
  return batches(files).flatMap((list): Item[] =>
    list.length < 3
      ? list.map(fileItem)
      : [makeGroup(`${keyBase}|batch:${changedAt(list[0]) ?? 'none'}`, 'batch', batchLabel(list), base, list, [...used, 'batch'])]
  )
}

// Files directly in one folder: one by one when few, else by type, else by
// batch, else one plain list.
function looseFiles(files: GitFile[], keyBase: string, dir: string, base: string, used: Split[]): Item[] {
  if (files.length <= SMALL) return files.map(fileItem)
  const where = dir === base ? '' : rel(dir, base)
  if (!used.includes('type')) {
    const items = byType(files, keyBase, where, dir, used)
    if (items.length > 1) return items
  }
  if (!used.includes('batch')) {
    const items = byBatch(files, keyBase, dir, used)
    if (items.length > 1) return items
  }
  return [makeGroup(`${keyBase}|files:${dir}`, 'files', where ? `Files in ${where}` : 'Files', dir, files, [...used, 'type', 'batch'])]
}

// ---- By folder ----

interface Node {
  prefix: string
  dirs: Map<string, Node>
  files: GitFile[] // directly in this folder
  all: GitFile[] // everything below it
}

function tree(files: GitFile[], base: string): Node {
  const make = (prefix: string): Node => ({ prefix, dirs: new Map(), files: [], all: [] })
  const root = make(base)
  for (const f of files) {
    // An untracked folder listed as "dir/" counts as one file.
    const parts = f.path.slice(base.length).replace(/\/$/, '').split('/')
    let node = root
    node.all.push(f)
    for (let i = 0; i < parts.length - 1; i++) {
      let child = node.dirs.get(parts[i])
      if (!child) node.dirs.set(parts[i], (child = make(node.prefix + parts[i] + '/')))
      child.all.push(f)
      node = child
    }
    node.files.push(f)
  }
  return root
}

// A folder whose only content is one subfolder is shown as that subfolder.
function collapse(node: Node): Node {
  while (!node.files.length && node.dirs.size === 1) node = node.dirs.values().next().value!
  return node
}

// Every file below is the same kind of asset or output: one bundle reads best.
function uniform(node: Node): boolean {
  if (node.all.length <= SMALL) return false
  const first = fileType(node.all[0].path)
  return first !== 'source' && first !== 'data' && first !== 'docs' && node.all.every((f) => fileType(f.path) === first)
}

type Unit = Node | Item
const isNode = (u: Unit): u is Node => 'dirs' in u

function byFolder(files: GitFile[], keyBase: string, base: string, used: Split[]): Item[] {
  const children = (node: Node): Unit[] => [
    ...[...node.dirs.values()].map(collapse),
    ...looseFiles(node.files, keyBase, node.prefix, base, used)
  ]
  let units = children(collapse(tree(files, base)))
  const settled = new Set<Node>()
  for (;;) {
    let pick: Node | undefined
    for (const u of units) if (isNode(u) && u.all.length > 1 && !settled.has(u) && (!pick || u.all.length > pick.all.length)) pick = u
    if (!pick) break
    const inner = children(pick)
    if (units.length + inner.length - 1 > BUDGET || inner.length < 2 || uniform(pick)) {
      settled.add(pick)
      continue
    }
    units = units.flatMap((u) => (u === pick ? inner : [u]))
  }
  return units.map((u) => {
    if (!isNode(u)) return u
    if (u.all.length === 1) return fileItem(u.all[0])
    return makeGroup(`${keyBase}|dir:${u.prefix}`, 'folder', rel(u.prefix, base), u.prefix, u.all, used)
  })
}

// ---- Putting it together ----

// Rows for a list of changes. `keyBase` keeps keys unique per list.
export function groupItems(files: GitFile[], mode: GroupBy, keyBase: string): { items: Item[]; picked: GroupBy } {
  if (mode === 'none' || files.length <= SMALL) return { items: files.map(fileItem), picked: mode }
  if (mode === 'folder') return { items: byFolder(files, keyBase, '', []), picked: 'folder' }
  if (mode === 'type') return { items: byType(files, keyBase, '', '', []), picked: 'type' }
  if (mode === 'batch') return { items: byBatch(files, keyBase, '', []), picked: 'batch' }

  // Auto: the fewest rows, as long as they actually split things up
  // (at least two rows, none holding more than 70% of the changes).
  const options: [GroupBy, Item[]][] = [
    ['folder', byFolder(files, keyBase, '', [])],
    ['batch', byBatch(files, keyBase, '', [])],
    ['type', byType(files, keyBase, '', '', [])]
  ]
  const meaningful = options.filter(
    ([, items]) => items.length > 1 && items.every((i) => i.kind === 'file' || i.files.length <= files.length * 0.7)
  )
  const best = (meaningful.length ? meaningful : options.slice(0, 1)).reduce((a, b) => (b[1].length < a[1].length ? b : a))
  return { items: best[1], picked: best[0] }
}

// What a group shows when you open it.
export function expandGroup(group: GroupItem): Item[] {
  const { files, key, base, used } = group
  if (files.length <= SMALL || group.how === 'files') return files.map(fileItem)
  if (group.how === 'folder' || (group.how === 'type' && !used.includes('folder')) || (group.how === 'batch' && !used.includes('folder'))) {
    const items = byFolder(files, key, group.how === 'folder' ? base : '', [...used, 'folder'])
    if (items.length > 1) return items
  }
  const items = looseFiles(files, key, base, base, used)
  return items.length === 1 && items[0].kind === 'group' ? files.map(fileItem) : items
}

// ---- Ignore hints ----

// If a group of new (untracked) files looks like build output, dependencies,
// a cache or generated media, the folder to add to .gitignore (relative to
// the repo root, ending in "/"). Otherwise null.
export function ignoreSuggestion(group: GroupItem): { folder: string; why: string } | null {
  if (group.files.length < 2 || !group.files.every((f) => f.workingDir === '?')) return null
  // The folder all its files share.
  let common = dirOf(group.files[0].path)
  for (const f of group.files) while (common && !f.path.startsWith(common)) common = dirOf(common)
  const parts = common.split('/').filter(Boolean)
  const at = parts.findIndex((s) => GENERATED_DIRS.has(s))
  if (at >= 0) {
    const name = parts[at]
    const why = name === 'node_modules' || name === '.venv' || name === 'venv' ? 'installed dependencies' : /cache|tmp/.test(name) ? 'a cache' : 'build output'
    return { folder: parts.slice(0, at + 1).join('/') + '/', why }
  }
  const last = parts.length ? parts[parts.length - 1] : ''
  if (last && MEDIA_DIR.test(last) && group.files.length >= 20 && group.files.every((f) => isMedia(fileType(f.path)))) {
    return { folder: common, why: 'generated media' }
  }
  return null
}
