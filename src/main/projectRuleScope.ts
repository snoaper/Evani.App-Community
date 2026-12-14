// An index for the worker's own checkout. Never read project contents into the start packet.
// The engine keeps its native instruction handling and normal file access checks.
import fs from 'node:fs/promises'
import path from 'node:path'
import { PROJECT_SCOPE_NOTE } from '../shared/bible/work'
import { gitEnvironment, gitText, NO_PROMPT_GIT_ENV } from './boundedRunCore'

const names = ['AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md']
const patterns = names.map(name => ':(glob)**/' + name)
const MAX_ENTRIES = 24
const MAX_CHARS = 2048
// Windows process startup alone can exceed a second with several active checkouts.
// The outer deadline also bounds directory checks and time in the command queue.
const INDEX_TIMEOUT_MS = 3000

// Check each component before descending. In particular a directory may have been
// replaced with a junction or an indexed regular file replaced with a symlink.
async function regularFile(root: string, file: string): Promise<boolean> {
  const parts = file.split('/')
  let current = root
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part)
    const stat = await fs.lstat(current).catch(() => null)
    if (!stat || stat.isSymbolicLink()) return false
    if (i === parts.length - 1) return stat.isFile() && stat.size > 0
    if (!stat.isDirectory()) return false
  }
  return false
}

async function scopeIndex(root: string, brief: string): Promise<string> {
  if (!path.isAbsolute(root) || !(await fs.lstat(root)).isDirectory()) return ''
  const marker = await fs.lstat(path.join(root, '.git'))
  if (!marker.isFile() && !marker.isDirectory()) return ''
  const list = await gitText(root, ['ls-files', '--stage', '-z', '--', ...patterns], {
    pre: ['-c', 'core.fsmonitor=false'], timeoutMs: INDEX_TIMEOUT_MS, maxBytes: 128 * 1024,
    env: { ...gitEnvironment(process.env, true), ...NO_PROMPT_GIT_ENV }
  })
  const task = brief.slice(0, 16384).replaceAll('\\', '/').toLowerCase()
  const candidates: { file: string; dir: string; priority: number }[] = []
  for (const record of list.split('\0')) {
    const file = /^100(?:644|755) [\da-f]+ 0\t(.{1,256})$/.exec(record)?.[1]
    if (!file) continue
    const parts = file.split('/')
    const name = parts.pop()!
    if (!names.includes(name) || parts.length > 12 || parts.some(p => !/^[\p{L}\p{N}_. -]+$/u.test(p) || /[. ]$/.test(p))) continue
    const dir = parts.join('/')
    const priority = !dir ? 0 : task.includes(dir.toLowerCase() + '/') ? 1 : 2
    candidates.push({ file, dir, priority })
  }
  candidates.sort((a, b) => a.priority - b.priority || a.dir.localeCompare(b.dir)
    || names.indexOf(path.posix.basename(a.file)) - names.indexOf(path.posix.basename(b.file)))
  const selected: string[] = []
  const overrides = new Set<string>()
  let length = 0
  for (const { file, dir } of candidates.slice(0, MAX_ENTRIES * 2)) {
    if (overrides.has(dir) && path.posix.basename(file) === 'AGENTS.md') continue
    if (!await regularFile(root, file)) continue
    if (path.posix.basename(file) === 'AGENTS.override.md') overrides.add(dir)
    length += file.length + 4
    if (length > MAX_CHARS) break
    selected.push(file)
    if (selected.length >= MAX_ENTRIES) break
  }
  return selected.length ? PROJECT_SCOPE_NOTE + ' (WORK-28)\n' + JSON.stringify(selected) : ''
}

export async function projectRuleScopeNote(root: string, brief: string): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      scopeIndex(root, brief),
      new Promise<string>(resolve => { timer = setTimeout(() => resolve(''), INDEX_TIMEOUT_MS + 250) })
    ])
  } catch {
    return ''
  } finally {
    clearTimeout(timer)
  }
}
