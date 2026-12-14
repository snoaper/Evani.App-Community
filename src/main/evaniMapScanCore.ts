// Evani.Map: which files a project has right now (docs/evani-map.md, "Incremental sync", step 1). One walk of the
// folder with the project's own ignore rules: a .gitignore at any level (a deeper one overrides a higher one, as git
// reads them), .git/info/exclude, and never .git, node_modules or anything behind a link. Each file comes back with its
// size and modified time: the next sync compares those first and hashes a file only when they differ.
// The walk hands control back between folders (`tick`), so the map process can answer a question in the middle of it.
// Electron-free; tests/evaniMapIndex.test.mjs.

import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import ignore, { type Ignore } from 'ignore'
import { gitEnvironment } from './boundedRunCore'
import { MAP_MAX_FILES } from '../shared/evaniMap'

export interface ScanFile {
  /** Relative to the project folder, with / between its parts. */
  path: string
  size: number
  mtime: number
}
export interface ScanResult {
  files: ScanFile[]
  /** The project has more files than the map takes: part of it is missing. */
  truncated: boolean
}

/** Never walked, whatever the ignore rules say. */
export const NEVER_WALKED: ReadonlySet<string> = new Set(['.git', 'node_modules'])

interface Rules {
  base: string // the folder the rules were written in ('' for the project folder)
  ig: Ignore
}

function rulesIn(dir: string, base: string, file = '.gitignore'): Rules | null {
  let text: string
  try {
    text = fs.readFileSync(path.join(dir, file), 'utf8')
  } catch {
    return null
  }
  if (!text.trim()) return null
  try {
    return { base, ig: ignore().add(text) }
  } catch {
    return null
  }
}

function ignored(rel: string, isDir: boolean, stack: readonly Rules[]): boolean {
  let out = false
  for (const r of stack) {
    const sub = (r.base ? rel.slice(r.base.length + 1) : rel) + (isDir ? '/' : '')
    if (!sub || sub === '/') continue
    const t = r.ig.test(sub)
    if (t.ignored) out = true
    else if (t.unignored) out = false
  }
  return out
}

/**
 * A git project's files as git itself lists them: saved ones (even where an ignore rule matches) and new ones no rule
 * ignores, with every rule git knows (a shared exclude file, the user's own). Null: not a git project, or git failed.
 */
export function gitFiles(root: string, timeoutMs = 30_000): Promise<string[] | null> {
  if (!fs.existsSync(path.join(root, '.git'))) return Promise.resolve(null)
  return new Promise((resolve) => {
    execFile('git', ['-C', root, 'ls-files', '-co', '--exclude-standard', '-z'], { windowsHide: true, timeout: timeoutMs, maxBuffer: 512 * 1024 * 1024, encoding: 'utf8', env: gitEnvironment(process.env, true) }, (err, stdout) => {
      if (err || typeof stdout !== 'string') return resolve(null)
      resolve(stdout.split('\0').filter((p) => p && !p.startsWith('.git/') && !p.split('/').includes('node_modules')))
    })
  })
}

export async function scanProject(root: string, o: { maxFiles?: number; tick?: () => Promise<void>; git?: boolean } = {}): Promise<ScanResult> {
  const max = o.maxFiles ?? MAP_MAX_FILES
  const files: ScanFile[] = []
  let truncated = false
  // A git project: git's own list (it knows rules this walk can't: shared and personal exclude files, saved files an
  // ignore rule matches). Anything else, or git not answering: the walk below.
  const listed = o.git === false ? null : await gitFiles(root)
  if (listed) {
    listed.sort()
    let n = 0
    for (const rel of listed) {
      if (files.length >= max) return { files, truncated: true }
      try {
        const st = fs.lstatSync(path.join(root, rel))
        if (st.isFile()) files.push({ path: rel, size: st.size, mtime: Math.floor(st.mtimeMs) })
      } catch {
        // listed by git, gone from the folder (deleted, not yet saved)
      }
      if (o.tick && ++n % 400 === 0) await o.tick()
    }
    return { files, truncated: false }
  }
  const top: Rules[] = []
  const exclude = rulesIn(path.join(root, '.git', 'info'), '', 'exclude')
  if (exclude) top.push(exclude)

  async function walk(dir: string, rel: string, stack: readonly Rules[]): Promise<void> {
    if (truncated) return
    const own = rulesIn(dir, rel)
    const rules = own ? [...stack, own] : stack
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return // a folder that can't be read is left out
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    const subs: string[] = []
    for (const e of entries) {
      if (e.isSymbolicLink()) continue
      const childRel = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (NEVER_WALKED.has(e.name) || ignored(childRel, true, rules)) continue
        subs.push(e.name)
      } else if (e.isFile()) {
        if (e.name === '.git' || ignored(childRel, false, rules)) continue // (a working copy's .git is a file)
        if (files.length >= max) {
          truncated = true
          return
        }
        try {
          const st = fs.statSync(path.join(dir, e.name))
          files.push({ path: childRel, size: st.size, mtime: Math.floor(st.mtimeMs) })
        } catch {
          // gone since the listing
        }
      }
    }
    if (o.tick) await o.tick()
    for (const name of subs) await walk(path.join(dir, name), rel ? `${rel}/${name}` : name, rules)
  }

  await walk(root, '', top)
  return { files, truncated }
}

/** A file's content hash as the map keeps it (SHA-256, 40 hex). */
export const hashOf = (data: Buffer | string): string => crypto.createHash('sha256').update(data).digest('hex').slice(0, 40)

/** A folder's hash from its children: files by their content hash, folders by their own hash. */
export function dirHash(children: readonly { name: string; hash: string; dir: boolean }[]): string {
  const h = crypto.createHash('sha256')
  for (const c of [...children].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) h.update(`${c.dir ? 'd' : 'f'} ${c.name} ${c.hash}\n`)
  return h.digest('hex').slice(0, 40)
}

export const dirOf = (rel: string): string => {
  const i = rel.lastIndexOf('/')
  return i < 0 ? '' : rel.slice(0, i)
}
export const baseOf = (rel: string): string => rel.slice(rel.lastIndexOf('/') + 1)
export const stemOf = (rel: string): string => {
  const name = baseOf(rel)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}
/** Every folder above a path, nearest first, ending with '' (the project folder). */
export function ancestorsOf(rel: string): string[] {
  const out: string[] = []
  for (let d = dirOf(rel); ; d = dirOf(d)) {
    out.push(d)
    if (!d) break
  }
  return out
}
