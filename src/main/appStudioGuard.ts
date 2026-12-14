// App Studio's path guard: which files in a design folder the edit agent may
// read and write, and which ones the history snapshots (appStudioHistory.ts).
//
//   - Inside the design folder, by its real path (no "..", no other drive, no
//     symlink or junction that leads out of it).
//   - Never node_modules, the Android/iOS projects, build output, the studio's
//     own history, .git, or secrets (keystores, .env files, service accounts).
//   - Writes also skip the files that wire the app to the studio and the build
//     (src/main.js, src/studio-bridge.js, vite.config.js, capacitor.config.*,
//     package.json, studio.json).
// No Electron here, so the tests run it in plain Node.

import fs from 'node:fs'
import path from 'node:path'

export const EXCLUDED_DIRS = new Set(['node_modules', 'android', 'ios', 'dist', 'build', '.studio', '.git', '.gradle', '.vite', '.idea', '.vscode'])
export const PROTECTED_FILES = new Set([
  'src/main.js',
  'src/studio-bridge.js',
  'vite.config.js',
  'capacitor.config.json',
  'capacitor.config.ts',
  'package.json',
  'package-lock.json',
  'studio.json',
  '.gitignore'
])
const SECRET = /\.(jks|keystore|p12|pfx|pem|key|der)$|^\.env(\..*)?$|^keystore\.properties$|^local\.properties$|service[-_]?account.*\.json$|^google-services\.json$/i
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[<>:"|?*\x00-\x1f]/

const caseless = process.platform === 'win32' || process.platform === 'darwin'
const norm = (p: string) => (caseless ? p.toLowerCase() : p)

function within(base: string, full: string): boolean {
  const b = norm(path.resolve(base))
  const f = norm(path.resolve(full))
  return f === b || f.startsWith(b.endsWith(path.sep) ? b : b + path.sep)
}

// A path relative to the design (forward slashes), or null when it's outside.
export function relInDesign(root: string, target: string): string | null {
  if (typeof target !== 'string' || !target.trim()) return null
  const full = path.resolve(root, target)
  if (!within(root, full)) return null
  return path.relative(path.resolve(root), full).split(path.sep).join('/')
}

// Whether a relative path is one the studio looks after (reads, writes, snapshots).
export function isManagedRel(rel: string): boolean {
  if (!rel || rel === '.') return false
  const parts = rel.split('/')
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return false
    if (BAD_CHARS.test(part) || DEVICE_NAME.test(part) || /[. ]$/.test(part)) return false
  }
  if (EXCLUDED_DIRS.has(parts[0].toLowerCase())) return false
  if (parts.some((p) => p.toLowerCase() === '.git' || p.toLowerCase() === 'node_modules')) return false
  if (SECRET.test(parts[parts.length - 1])) return false
  return true
}

export const isProtectedRel = (rel: string) => PROTECTED_FILES.has(rel.toLowerCase())

// The real path of the deepest part of `full` that exists (to catch symlinks and junctions).
function realExisting(full: string): string | null {
  let current = full
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), path.relative(current, full))
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return null
      current = parent
    }
  }
}

export type GuardResult = { ok: true; rel: string; full: string } | { ok: false; reason: string }

// May the edit agent touch this file? `write`: Edit/Write (stricter than reading).
export function checkDesignPath(root: string, target: string, write: boolean): GuardResult {
  const rel = relInDesign(root, target)
  if (rel === null) return { ok: false, reason: 'Only files inside the app’s design folder can be used.' }
  if (rel === '') return write ? { ok: false, reason: 'That is the design folder itself, not a file.' } : { ok: true, rel, full: path.resolve(root) }
  if (!isManagedRel(rel)) return { ok: false, reason: `${rel} is off limits (dependencies, the Android project, build output, history or secrets).` }
  if (write && isProtectedRel(rel)) return { ok: false, reason: `${rel} connects the app to the studio and the build; leave it as it is.` }
  const full = path.resolve(root, ...rel.split('/'))
  const real = realExisting(full)
  let realRoot: string
  try {
    realRoot = fs.realpathSync.native(path.resolve(root))
  } catch {
    return { ok: false, reason: 'The design folder is missing.' }
  }
  if (!real || !within(realRoot, real)) return { ok: false, reason: 'That leads outside the design folder.' }
  return { ok: true, rel, full }
}

// A search (Glob/Grep): its folder must be the design or inside it, and a
// pattern mustn't climb out or name another drive.
export function checkSearch(root: string, input: { path?: unknown; pattern?: unknown; glob?: unknown }): GuardResult {
  const dir = typeof input.path === 'string' && input.path.trim() ? input.path : '.'
  const found = checkDesignPath(root, dir, false)
  if (!found.ok) return found
  for (const p of [input.pattern, input.glob]) {
    if (typeof p !== 'string') continue
    if (/(^|[\\/])\.\.([\\/]|$)/.test(p) || path.isAbsolute(p) || /^[a-zA-Z]:/.test(p) || p.startsWith('\\\\') || p.startsWith('~')) {
      return { ok: false, reason: 'Search patterns must stay inside the design folder.' }
    }
  }
  return found
}

export const EDIT_TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep'] as const
export const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

// The guard for one tool call by the edit agent.
export function checkToolCall(root: string, tool: string, input: Record<string, unknown>): GuardResult {
  if (!(EDIT_TOOLS as readonly string[]).includes(tool)) return { ok: false, reason: `The design editor can’t use ${tool}.` }
  if (tool === 'Glob' || tool === 'Grep') return checkSearch(root, input)
  const file = input.file_path
  if (typeof file !== 'string') return { ok: false, reason: 'No file named.' }
  return checkDesignPath(root, file, WRITE_TOOLS.has(tool))
}

// Every file the studio looks after in a design, relative, sorted (for snapshots and the file list).
export function listManagedFiles(root: string, maxFiles = 2000, maxBytes = 5 * 1024 * 1024): { rel: string; size: number; mtimeMs: number }[] {
  const out: { rel: string; size: number; mtimeMs: number }[] = []
  const walk = (dir: string, prefix: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (out.length >= maxFiles) return
      const rel = prefix ? `${prefix}/${e.name}` : e.name
      if (!isManagedRel(rel)) continue
      if (e.isDirectory()) walk(path.join(dir, e.name), rel)
      else if (e.isFile()) {
        try {
          const st = fs.statSync(path.join(dir, e.name))
          if (st.size <= maxBytes) out.push({ rel, size: st.size, mtimeMs: st.mtimeMs })
        } catch {
          // gone
        }
      }
    }
  }
  walk(path.resolve(root), '')
  return out.sort((a, b) => a.rel.localeCompare(b.rel))
}
