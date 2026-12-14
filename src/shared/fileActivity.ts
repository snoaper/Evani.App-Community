// The Files tab's live picture of what Claude is doing to a project's files
// (src/main/fileActivity.ts builds it from hook events and git, with no model
// calls). Types shared by the main process and the window, and the pure
// helpers the tree uses: each file's route (its parent folders), what every
// folder should show, and a file's type badge.

export type TouchKind = 'read' | 'edit'

// One file (or folder) Claude has touched this session.
export interface FileMark {
  path: string // relative to the project folder, forward slashes ('' is never used)
  kind: TouchKind // the strongest touch so far: edit beats read
  lastKind: TouchKind // the latest touch
  active: boolean // Claude is on it right now
  at: number // the latest touch
  agent: string // who: "Orchestrator" or the worker's task
  dir?: boolean // a folder (a search inside it)
  hidden?: boolean // hidden from the tree (.gitignore, node_modules)
  committedAt?: number // its change landed in a commit then
}

export type ChangeStatus = 'modified' | 'added' | 'deleted' | 'untracked' | 'renamed' | 'conflict'

// A file that's changed but not committed (git status), with its line counts.
export interface ChangedFile {
  path: string
  status: ChangeStatus
  added?: number
  deleted?: number
  dir?: boolean // a whole new folder git lists as one entry
}

export interface FileGitView {
  isRepo: boolean
  branch: string
  changed: ChangedFile[]
  truncated: boolean // more changes than we list
  checkedAt: number
}

export interface FileActivityView {
  projectId: string
  marks: FileMark[] // newest first
  committed: { path: string; at: number }[] // still green (younger than fadeMs)
  git: FileGitView | null // null until the first check
  fadeMs: number // how long a committed file stays green
  now: number // the main process's clock when this was made
  // Stage 5b C6 (switch files.view on): the shared file record's view of this project: who has each file reserved, who
  // is changing it, its revision, the helpers' own copies (src/shared/fileDesk.ts). Absent while the switch is off or
  // shadow, so the tab is today's exactly.
  desk?: import('./fileDesk').FileDeskView
}

export const COMMITTED_FADE_MS = 5 * 60_000

// ---- Routes ----

// The folders on the way to `path`, outermost first: "src/api/client.js" ->
// ["src", "src/api"].
export function routeOf(path: string): string[] {
  const parts = path.split('/').filter(Boolean)
  const out: string[] = []
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join('/'))
  return out
}

export const parentOf = (path: string): string => {
  const i = path.lastIndexOf('/')
  return i < 0 ? '' : path.slice(0, i)
}

export const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

// What each tree row should show, worked out once per update.
export interface TreeMarks {
  active: Map<string, FileMark> // files and folders Claude is on now
  route: Map<string, TouchKind> // folders on the way to an active one (edit wins)
  changed: Map<string, ChangedFile> // not committed
  changedCount: Map<string, number> // folder -> changes inside it
  committed: Set<string> // green files
  committedRoute: Set<string> // folders with a green file inside
  touched: Map<string, FileMark> // every mark, by path
}

export function treeMarks(view: FileActivityView | null): TreeMarks {
  const out: TreeMarks = {
    active: new Map(),
    route: new Map(),
    changed: new Map(),
    changedCount: new Map(),
    committed: new Set(),
    committedRoute: new Set(),
    touched: new Map()
  }
  if (!view) return out
  for (const mark of view.marks) {
    out.touched.set(mark.path, mark)
    if (!mark.active) continue
    out.active.set(mark.path, mark)
    for (const folder of routeOf(mark.path)) if (out.route.get(folder) !== 'edit') out.route.set(folder, mark.lastKind)
  }
  for (const change of view.git?.changed ?? []) {
    out.changed.set(change.path, change)
    for (const folder of routeOf(change.path)) out.changedCount.set(folder, (out.changedCount.get(folder) ?? 0) + 1)
  }
  for (const c of view.committed) {
    out.committed.add(c.path)
    for (const folder of routeOf(c.path)) out.committedRoute.add(folder)
  }
  return out
}

// The file Claude is on right now (the latest active one), for "Right now".
export function currentMark(view: FileActivityView | null): FileMark | null {
  let best: FileMark | null = null
  for (const m of view?.marks ?? []) if (m.active && !m.hidden && (!best || m.at > best.at)) best = m
  if (!best) for (const m of view?.marks ?? []) if (m.active && (!best || m.at > best.at)) best = m
  return best
}

// "clean, nothing changed" / "3 files changed, not committed".
export function changeSummary(git: FileGitView | null): string {
  if (!git) return 'checking…'
  if (!git.isRepo) return 'not tracked by git'
  const n = git.changed.length
  if (!n) return 'clean, nothing changed'
  return `${n}${git.truncated ? '+' : ''} ${n === 1 ? 'file' : 'files'} changed, not committed`
}

// A short type badge for a file name: "JS", "MD", "{ }"...
const BADGES: Record<string, string> = {
  js: 'JS', mjs: 'JS', cjs: 'JS', jsx: 'JSX', ts: 'TS', mts: 'TS', cts: 'TS', tsx: 'TSX',
  json: '{ }', md: 'MD', mdx: 'MD', txt: 'TXT', css: 'CSS', scss: 'CSS', html: 'HTML', htm: 'HTML',
  py: 'PY', rs: 'RS', go: 'GO', java: 'JAVA', kt: 'KT', swift: 'SW', cs: 'C#', cpp: 'C++', c: 'C', h: 'H',
  sh: 'SH', ps1: 'PS', bat: 'BAT', cmd: 'CMD', yml: 'YML', yaml: 'YML', toml: 'TOML', xml: 'XML', ini: 'INI',
  png: 'IMG', jpg: 'IMG', jpeg: 'IMG', gif: 'GIF', webp: 'IMG', svg: 'SVG', ico: 'ICO',
  mp4: 'VID', webm: 'VID', mov: 'VID', mp3: 'AUD', wav: 'AUD', ogg: 'AUD',
  pdf: 'PDF', csv: 'CSV', doc: 'DOC', docx: 'DOC', xls: 'XLS', xlsx: 'XLS', ppt: 'PPT', pptx: 'PPT',
  zip: 'ZIP', glb: '3D', gltf: '3D', fbx: '3D', obj: '3D', lock: 'LOCK', log: 'LOG', sql: 'SQL', env: 'ENV'
}
export function typeBadge(name: string): string {
  const lower = name.toLowerCase()
  if (lower === '.gitignore' || lower === '.gitattributes') return 'GIT'
  if (lower.startsWith('.env')) return 'ENV'
  const dot = lower.lastIndexOf('.')
  if (dot <= 0) return ''
  return BADGES[lower.slice(dot + 1)] ?? lower.slice(dot + 1, dot + 4).toUpperCase()
}
