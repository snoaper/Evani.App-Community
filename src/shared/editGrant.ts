// Folder grants for file edits outside the project folder.
//
// When a thread wants to change a file outside its project, its Allow card offers two answers:
//   "Allow this change"         that one edit only; the next one in the folder asks again;
//   "Allow edits in <folder>"   this project may edit files in that folder and its subfolders
//                               from now on, with no card (a plain line in the chat says so).
// Grants are kept per project, until you remove them (Settings › Chat & agents › Safety, and the
// Threads panel's "Allowed edit folders"). They are the project's allowed folders (Project.allowedPaths),
// the same list the folder lock uses (src/main/activity.ts).
//
// A grant only ever covers the file-edit steps (Write, Edit, MultiEdit, NotebookEdit): never a shell
// command, a delete, the internet or publishing. Those ask as before, and Bypass permissions is untouched.
//
// Matching is careful, because a loose match would let edits into places you never allowed:
//   - paths are normalised first: / and \ alike, . and .. worked out (climbing above the drive is
//     refused), case ignored (Windows), the \\?\ prefix dropped, trailing dots and spaces dropped as
//     Windows does, and no trailing separator; a relative path is placed from the folder the step runs in;
//   - a folder covers itself and what is under it only: C:\VibeArea\Evani.Dev doesn't cover
//     C:\VibeArea\Evani.Dev-match3;
//   - the main process resolves junctions, symlinks and 8.3 short names (real path of the nearest
//     existing folder) before it asks here (src/main/editGrant.ts);
//   - some folders are never offered or honoured (dangerFor): a drive or share root, your user folder
//     and the folders that hold it, AppData and its Roaming/Local roots, Windows, Program Files,
//     ProgramData, Evani.App's own data and install folders, anything the data guard protects, folders
//     holding keys or sign-ins (.ssh, .aws, .claude, a "API Keys" folder ...), the project folder itself
//     and the folders that hold it (that would cover every project). For those, only "Allow this change".
//   - a file in such a place (a .git or .claude folder inside a granted repo, say) still asks.
//
// Pure (no Node, no Electron), so the window, the main process and tests/editGrant.test.mjs share it.

import { isVisibleText } from './cardContract'

export const GRANT_EDIT_TOOLS: readonly string[] = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']

export interface GrantContext {
  home?: string // the user's folder (C:\Users\you)
  appData?: string // %APPDATA% (…\AppData\Roaming)
  localAppData?: string // %LOCALAPPDATA% (…\AppData\Local)
  // Whole trees no grant may reach into: Windows, Program Files, ProgramData, Evani.App's data and
  // install folders, the data guard's folders, key folders.
  protectedTrees?: string[]
  // Folders no grant may cover (a grant there or above them is refused): the project folder, the
  // folder all projects live in.
  broadRoots?: string[]
}

// ---- Paths ----

// A Windows path in one comparable form (lower case, \ only, no trailing \ except a drive root "c:\"),
// or null when it can't be placed safely: empty, relative with no base, above the drive root,
// drive-relative (C:foo), an alternate data stream, a device path, or characters Windows refuses.
export function normPath(p: string, base?: string): string | null {
  let s = String(p ?? '').trim()
  if (!s || s.includes('\u0000')) return null
  s = s.replace(/\//g, '\\')
  // \\?\C:\x and \\.\C:\x; \\?\UNC\server\share
  const device = /^\\\\[?.]\\(.*)$/.exec(s)
  if (device) {
    s = device[1]
    if (/^unc\\/i.test(s)) s = `\\\\${s.slice(4)}`
    else if (!/^[a-z]:(\\|$)/i.test(s)) return null // a device, not a file
  }
  // Git Bash: /c/Users/... (a single letter first)
  const gitBash = /^\\([a-z])(\\.*)?$/i.exec(s)
  if (gitBash) s = `${gitBash[1]}:${gitBash[2] ?? '\\'}`
  if (/[<>"|?*\u0001-\u001f]/.test(s)) return null
  let prefix: string
  let rest: string
  if (/^[a-z]:(\\|$)/i.test(s)) {
    prefix = s.slice(0, 2).toLowerCase()
    rest = s.slice(2)
  } else if (s.startsWith('\\\\')) {
    const m = /^\\\\([^\\]+)\\([^\\]+)(\\.*)?$/.exec(s)
    if (!m) return null
    prefix = `\\\\${m[1].toLowerCase()}\\${m[2].toLowerCase()}`
    rest = m[3] ?? ''
  } else if (/^[a-z]:/i.test(s) || s.startsWith('\\')) {
    return null // C:foo or \foo: depends on a current folder we can't see
  } else {
    if (!base) return null
    const b = normPath(base)
    return b ? normPath(`${b}\\${s}`) : null
  }
  const parts: string[] = []
  for (const raw of rest.split('\\')) {
    if (!raw || raw === '.') continue
    if (raw === '..') {
      if (!parts.length) return null // above the root
      parts.pop()
      continue
    }
    if (raw.includes(':')) return null // file.txt:stream
    // Windows drops trailing dots and spaces ("folder." is "folder").
    const part = raw.replace(/[. ]+$/, '')
    if (!part) return null
    parts.push(part.toLowerCase())
  }
  return parts.length ? `${prefix}\\${parts.join('\\')}` : `${prefix}\\`
}

// Whether `folder` is `file` or holds it (both normalised). Never by a bare prefix.
export function covers(folder: string, file: string): boolean {
  if (!folder || !file) return false
  if (folder === file) return true
  return file.startsWith(folder.endsWith('\\') ? folder : `${folder}\\`)
}

const isRoot = (n: string): boolean => /^[a-z]:\\$/.test(n) || /^\\\\[^\\]+\\[^\\]+\\?$/.test(n)

const segments = (n: string): string[] => n.replace(/^[a-z]:\\|^\\\\[^\\]+\\[^\\]+\\?/, '').split('\\').filter(Boolean)

// Folders that hold keys, sign-ins or a tool's own settings.
const SENSITIVE_FOLDERS = new Set(['.ssh', '.aws', '.azure', '.gnupg', '.gpg', '.kube', '.docker', '.claude', '.git', '.config', '.vscode-server', 'credentials'])
const SECRET_NAME = /(^|[\s._-])(api[\s._-]?keys?|secrets?|credentials?|passwords?|private[\s._-]?keys?)([\s._-]|$)/i
// Files that hold sign-ins.
const SENSITIVE_FILES = new Set(['.npmrc', '.netrc', '_netrc', '.git-credentials', '.pypirc', '.gitconfig'])

function sensitiveSegment(n: string): string | null {
  for (const s of segments(n)) if (SENSITIVE_FOLDERS.has(s) || SECRET_NAME.test(s)) return s
  return null
}

const norms = (list: (string | undefined)[] | undefined): string[] =>
  (list ?? []).map((p) => (p ? normPath(p) : null)).filter((p): p is string => !!p)

function rootsOf(ctx: GrantContext): string[] {
  const out = norms([ctx.home, ctx.appData, ctx.localAppData, ...(ctx.broadRoots ?? [])])
  // The folders above them: C:\Users, …\AppData.
  for (const p of norms([ctx.home, ctx.appData, ctx.localAppData])) {
    const up = parentOf(p)
    if (up) out.push(up)
  }
  return out
}

// Why a folder can't be granted, in plain words; null when it can.
export function dangerFor(folder: string, ctx: GrantContext = {}): string | null {
  const n = normPath(folder)
  if (!n) return "Evani.App can't place this folder"
  if (isRoot(n)) return 'it is a whole drive'
  const seg = sensitiveSegment(n)
  if (seg) return 'it holds keys, sign-ins or settings'
  for (const t of norms(ctx.protectedTrees)) if (covers(t, n) || covers(n, t)) return 'it is a system folder or holds Evani.App’s own files'
  for (const r of rootsOf(ctx)) if (covers(n, r)) return 'it is too broad (it holds your user folder, app data or projects)'
  return null
}

// Whether one file may never be edited under a grant (it still asks).
export function fileNeedsAsk(file: string, ctx: GrantContext = {}): boolean {
  const n = normPath(file)
  if (!n || isRoot(n)) return true
  if (sensitiveSegment(n)) return true
  const name = n.split('\\').pop() ?? ''
  if (SENSITIVE_FILES.has(name)) return true
  return norms(ctx.protectedTrees).some((t) => covers(t, n))
}

// The folder holding `p` (both normalised), or null at a root.
export function parentOf(n: string): string | null {
  if (isRoot(n)) return null
  const i = n.lastIndexOf('\\')
  if (i < 0) return null
  const up = n.slice(0, i)
  return /^[a-z]:$/.test(up) ? `${up}\\` : /^\\\\[^\\]+$/.test(up) ? null : up
}

// The same, on a path as written (its case kept): for the folder offered on a card.
function parentRaw(p: string): string {
  const s = p.replace(/[\\/]+$/, '')
  const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'))
  if (i < 0) return s
  const up = s.slice(0, i)
  return /^[a-z]:$/i.test(up) ? `${up}\\` : up
}

// ---- What a card offers ----

// The step's target file, as an absolute path (as written, case kept), when it is a file edit.
export function editTargetOf(tool: string, input: unknown, cwd: string): string | null {
  if (!GRANT_EDIT_TOOLS.includes(tool)) return null
  const i = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  const p = typeof i.file_path === 'string' ? i.file_path : typeof i.notebook_path === 'string' ? i.notebook_path : ''
  if (!p.trim()) return null
  if (/^[a-z]:[\\/]|^[\\/]{2}/i.test(p)) return p
  const gitBash = /^\/([a-z])(\/.*)?$/i.exec(p)
  if (gitBash) return `${gitBash[1].toUpperCase()}:${(gitBash[2] ?? '\\').replace(/\//g, '\\')}`
  if (!cwd) return null
  return `${cwd.replace(/[\\/]+$/, '')}\\${p.replace(/\//g, '\\')}`
}

// Whether the edit is outside the project folder (and so may get a folder offer or be granted).
export function outsideProject(file: string, projectPath: string): boolean {
  const f = normPath(file)
  const p = normPath(projectPath)
  if (!f) return false
  return !p || !covers(p, f)
}

// The folder a card offers for an edit outside the project: the repository the file is in (its git
// root, found by the main process, when it's a sensible folder: not one holding the project), else the
// file's own folder; null when neither may be granted. Case kept as written.
export function offerFolder(file: string, ctx: GrantContext & { projectPath?: string; gitRoot?: string | null } = {}): string | null {
  const f = normPath(file)
  if (!f || fileNeedsAsk(file, ctx)) return null
  const project = ctx.projectPath ? normPath(ctx.projectPath) : null
  if (project && covers(project, f)) return null
  const candidates: string[] = []
  const git = ctx.gitRoot ? normPath(ctx.gitRoot) : null
  if (ctx.gitRoot && git && git !== f && covers(git, f) && !(project && covers(git, project))) candidates.push(ctx.gitRoot.replace(/[\\/]+$/, ''))
  candidates.push(parentRaw(file))
  for (const c of candidates) {
    const n = normPath(c)
    if (!n || n === f || (project && covers(n, project))) continue
    if (!dangerFor(c, ctx)) return c
  }
  return null
}

// The grant (as saved) that lets this edit go ahead with no card, or null: the file is outside the
// project, in no place that always asks, and under a granted folder that may be granted.
export function grantFor(grants: readonly string[] | undefined, file: string, ctx: GrantContext & { projectPath?: string } = {}): string | null {
  const f = normPath(file)
  if (!f || !grants?.length || fileNeedsAsk(file, ctx)) return null
  if (ctx.projectPath && !outsideProject(file, ctx.projectPath)) return null
  for (const g of grants) {
    const n = typeof g === 'string' ? normPath(g) : null
    if (!n || n === f || dangerFor(g, ctx)) continue
    if (covers(n, f)) return g
  }
  return null
}

// Adding a grant: the list with it once (an equal path, any case or slashes, isn't added twice).
export function withGrant(grants: readonly string[] | undefined, folder: string): string[] {
  const list = [...(grants ?? [])]
  const n = normPath(folder)
  if (!n) return list
  return list.some((g) => normPath(g) === n) ? list : [...list, folder]
}

// Removing one: every saved form of that folder goes.
export function withoutGrant(grants: readonly string[] | undefined, folder: string): string[] {
  const n = normPath(folder)
  return (grants ?? []).filter((g) => g !== folder && (!n || normPath(g) !== n))
}

// ---- Words ----

const GENERIC = new Set(['src', 'lib', 'app', 'bin', 'out', 'dist', 'build', 'data', 'assets', 'docs', 'doc', 'test', 'tests', 'scripts', 'public', 'kits', 'source', 'code', 'files'])

// A folder name fit for a card's face (cardContract.ts): no drive letter, path, file-like or technical name.
const plainName = (name: string | undefined): name is string => !!name && !/^[A-Za-z]:$/.test(name) && isVisibleText(name)

// The folder as a card's face names it (a button "Allow edits in <label>"): its own name, with the one
// above when the name alone says little ("the src folder of Gauntlet"), never a path. A name that isn't
// plain falls back to the folder above it, or "this folder"; the full path stays on the card's Details.
export function folderLabel(folder: string): string {
  const parts = folder.replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean)
  const last = parts[parts.length - 1] ?? folder
  const parent = parts.length >= 3 ? parts[parts.length - 2] : undefined
  if (parts.length >= 3 && (last.length <= 3 || GENERIC.has(last.toLowerCase()))) {
    if (plainName(last) && plainName(parent)) return `the ${last} folder of ${parent}`
    return plainName(parent) ? `a folder in ${parent}` : 'this folder'
  }
  if (plainName(last)) return last
  return plainName(parent) ? `a folder in ${parent}` : 'this folder'
}

export const allowFolderButton = (folder: string): string => `Allow edits in ${folderLabel(folder)}`
export const ALLOW_THIS_CHANGE = 'Allow this change'

// The plain line in the chat when an edit went ahead under a grant (n edits in a row, one line).
export function grantedEditNote(count: number, folder: string): string {
  const where = folderLabel(folder)
  return count > 1 ? `Edited ${count} files in a folder you allowed (${where})` : `Edited a file in a folder you allowed (${where})`
}
