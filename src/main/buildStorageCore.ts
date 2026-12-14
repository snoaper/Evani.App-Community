// An optional per-computer destination for reproducible outputs only.
// Never rebase devWorkRoot, old file-register keys, checkouts, merges or
// recovery when this changes. Every writer gets just its project's child.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { writeFileAtomicSync } from './atomicWriteCore'
import { ensureEvaniRoot } from './evaniDirCore'
import type { BuildLocationView } from '../shared/buildLocation'

type Project = { id: string; path: string }
type Location = { parent: string; directory: string; identity: string }
type Environment = Record<string, string | undefined>
const LABEL = 'Evani builds'
const marker = '.evani-build-storage'
const automatic = 'build-cache'
const stamp = 'Evani.App reusable compiler output 1\n'
export const projectBucket = (root: string): string => {
  const full = path.resolve(root)
  const canonical = process.platform === 'win32' ? full.toLowerCase() : full
  return 'project-' + createHash('sha256').update(canonical).digest('hex').slice(0, 20)
}

function ordinary(dir: string): boolean {
  try {
    const st = fs.lstatSync(dir)
    return st.isDirectory() && !st.isSymbolicLink() && path.relative(fs.realpathSync.native(dir), path.resolve(dir)) === ''
  } catch { return false }
}
function inside(root: string, dir: string): boolean {
  const rel = path.relative(root, dir)
  return rel === '' || !(rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
}
function child(parent: string, name: string): string {
  if (!ordinary(parent)) throw Error('The build storage parent is unavailable or linked.')
  const dir = path.join(parent, name)
  try { fs.mkdirSync(dir) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
  if (!ordinary(dir)) throw Error('The build folder is unavailable or linked.')
  return dir
}
function identity(dir: string): string {
  const st = fs.lstatSync(dir, { bigint: true })
  if (!st.ino || !st.isDirectory() || st.isSymbolicLink()) throw Error('Cannot identify the selected drive.')
  return [st.dev, st.ino, st.birthtimeNs].join(':')
}

// Do not adopt an unrelated populated folder, even if it has our usual name.
function marked(dir: string, expected: string): boolean {
  try {
    const f = path.join(dir, marker)
    const s = fs.lstatSync(f)
    return ordinary(dir) && s.isFile() && !s.isSymbolicLink() && s.nlink === 1 && s.size <= 1024 && fs.readFileSync(f, 'utf8') === expected
  } catch { return false }
}
function ownFolder(parent: string, name: string, expected: string): string {
  const dir = child(parent, name)
  if (!marked(dir, expected)) {
    if (fs.readdirSync(dir).length) throw Error('That location already contains unrelated files. Choose a different folder.')
    fs.writeFileSync(path.join(dir, marker), expected, { flag: 'wx', flush: true })
  }
  if (!marked(dir, expected)) throw Error('Evani could not verify the build folder.')
  return dir
}

export function cargoPathSet(root: string, env: Environment): boolean {
  if (Object.entries(env).some(([k,v]) => /^(?:CARGO_TARGET_DIR|CARGO_BUILD_TARGET_DIR|CARGO_BUILD_BUILD_DIR)$/i.test(k) && !!v)) return true
  const dirs = new Set([env.CARGO_HOME || process.env.CARGO_HOME || path.join(os.homedir(),'.cargo')])
  for(let dir=path.resolve(root);;dir=path.dirname(dir)) {
    dirs.add(path.join(dir,'.cargo'))
    if(dir===path.dirname(dir))break
  }
  for (const dir of dirs) for (const n of ['config.toml','config']) {
    try {
      const file = path.join(dir,n)
      const st = fs.lstatSync(file)
      if (!st.isFile() || st.size > 256 * 1024 || /(?:target-dir|target_dir|build-dir|CARGO_TARGET_DIR)['"]?\s*=/im.test(fs.readFileSync(file, 'utf8'))) return true
    } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return true }
  }
  return false
}

export function createBuildStorage(options: {
  file: string
  projects: () => readonly Project[]
  protectedRoots: () => readonly string[]
  write?: (file: string, text: string) => void
}) {
  let selected: Location | undefined
  let unreadable = false
  try {
    const raw = JSON.parse(fs.readFileSync(options.file, 'utf8'))
    if (raw?.current) {
      const l = raw.current
      if (typeof l.parent !== 'string' || typeof l.directory !== 'string' || typeof l.identity !== 'string') throw Error('Invalid build location')
      selected = l
    }
  } catch (e) { unreadable = (e as NodeJS.ErrnoException).code !== 'ENOENT' }

  const allowed = (l: Pick<Location, 'parent' | 'directory'>) => {
    if (!path.isAbsolute(l.parent) || /^\\\\/.test(l.parent) || path.resolve(l.parent) !== l.parent ||
        l.directory !== path.join(l.parent, LABEL) || !ordinary(l.parent)) return false
    const blocked = [...options.protectedRoots(), ...options.projects().map(p => p.path)].filter(Boolean)
    return !blocked.some(f => inside(path.resolve(f), l.directory) || inside(l.directory, path.resolve(f)))
  }
  const available = (l: Location): boolean => {
    try {
      return allowed(l) && marked(l.directory, stamp) && identity(l.directory) === l.identity
    } catch { return false }
  }
  const status = (): BuildLocationView => {
    if (unreadable) return { selected: null, available: false, note: 'Reset or choose a build folder. The saved location could not be read.' }
    if (!selected) return { selected: null, available: true }
    const ok = available(selected)
    return { selected: selected.directory, available: ok, ...(!ok ? { note: 'The chosen drive is unavailable. New jobs use the project default until it reconnects.' } : {}) }
  }
  const save = (next: Location | null) => {
    ;(options.write ?? writeFileAtomicSync)(options.file, JSON.stringify({ version: 1, current: next }))
    selected = next ?? undefined
    unreadable = false
    return status()
  }
  const choose = (parent: string) => {
    if (typeof parent !== 'string' || !path.isAbsolute(parent)) throw Error('Choose a local folder.')
    const next = { parent: path.resolve(parent), directory: path.join(path.resolve(parent), LABEL) }
    if (!allowed(next)) throw Error('Choose a local folder outside source projects, sign-in folders and application data.')
    const dir = ownFolder(next.parent, LABEL, stamp)
    const probe = path.join(dir, '.write-' + randomBytes(12).toString('hex'))
    fs.writeFileSync(probe, '', { flag:'wx' })
    fs.unlinkSync(probe)
    return save({ ...next, identity: identity(dir) })
  }
  // Evani owns a small, fixed namespace per project. Cargo itself locks the
  // shared target directory and distinguishes profiles, triples and inputs.
  // Never create a target per worker, worktree, prompt or retry.
  const forProject = (project: Project, purpose: 'cargo' | 'preview' = 'cargo'): string | undefined => {
    if (!project?.path || !options.projects().some(p => p.id === project.id && p.path && path.resolve(p.path) === path.resolve(project.path))) return
    const root = path.resolve(project.path)
    if (!ordinary(root)) return
    const key = projectBucket(root)
    const chosen = selected && available(selected) ? selected : undefined
    try {
      const base = chosen ? chosen.directory : ensureEvaniRoot(root)
      const folder = ownFolder(base, chosen ? key : automatic, stamp + key + '\n')
      return child(folder, purpose)
    } catch { return undefined } // a read-only project can still be opened
  }
  const env = (p: Project, existing: Environment = {}): Record<string,string> => {
    if (!p?.path || process.env.CARGO_TARGET_DIR || process.env.CARGO_BUILD_TARGET_DIR || process.env.CARGO_BUILD_BUILD_DIR || !fs.existsSync(path.join(p.path,'Cargo.toml')) || cargoPathSet(p.path, existing)) return {}
    const target = forProject(p)
    return target ? { CARGO_TARGET_DIR: target } : {}
  }
  const envForRoot = (root: string, existing: Environment) => {
    const p = options.projects().find(p => p.path && path.resolve(p.path) === path.resolve(root))
    return p ? env(p, existing) : {}
  }
  return { choose, reset: () => save(null), status, forProject, env, envForRoot }
}

type Storage = ReturnType<typeof createBuildStorage>
let current: Storage | undefined
export function installBuildStorage(storage: Storage): void { current = storage }
export const projectBuildEnv = (p: Project, existing: Environment = {}): Record<string,string> => current?.env(p,existing) ?? {}
export const registeredBuildEnv = (root: string, existing: Environment): Record<string,string> => current?.envForRoot(root, existing) ?? {}
export const previewBuildTarget = (p: Project): string | undefined => current?.forProject(p,'preview')
