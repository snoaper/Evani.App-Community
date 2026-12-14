// Git never shows Evani.App's own notes folder (`.evani/`) as a new file in a project's working copies (no Electron).
//
// Why (the audit of 20 Nov 2026, R3): helpers make `.evani/tmp` with a plain mkdir, without the self-ignore file
// Evani.App writes, and not every project's .gitignore lists `.evani/`, so 217 merged copies of this project showed
// one untracked entry, `.evani/`, and read as holding unsaved work for good. One line in the project's own
// `info/exclude` (in git's shared folder: it covers the main folder and every working copy, and is never committed)
// stops that at the source. Only ever appended, once; nothing else in the file changes. A `.git` that is a link, or an
// exclude file that is a link, is left alone. Tests: tests/diskCopyRescue.test.mjs.

import fs from 'node:fs'
import path from 'node:path'

export const EVANI_EXCLUDE_LINE = '.evani/'

// Git's shared folder for a project folder: `<project>/.git` when it is a folder; for a working copy (`.git` is a
// file naming `<common>/worktrees/<name>`), the folder its `commondir` names. Null: not a git folder, or a link.
export function commonGitDir(projectPath: string): string | null {
  const dotGit = path.join(projectPath, '.git')
  let st: fs.Stats
  try {
    st = fs.lstatSync(dotGit)
  } catch {
    return null
  }
  if (st.isSymbolicLink()) return null
  if (st.isDirectory()) return dotGit
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'))
    if (!m) return null
    const admin = path.resolve(projectPath, m[1].trim())
    const common = fs.readFileSync(path.join(admin, 'commondir'), 'utf8').trim()
    return common ? path.resolve(admin, common) : null
  } catch {
    return null
  }
}

const done = new Set<string>()

// Add `.evani/` to the project's `info/exclude` when it isn't there. True when the line is there afterwards.
export function excludeEvani(projectPath: string): boolean {
  const common = commonGitDir(projectPath)
  if (!common) return false
  const key = path.resolve(common).toLowerCase()
  if (done.has(key)) return true
  const info = path.join(common, 'info')
  const file = path.join(info, 'exclude')
  try {
    try {
      if (fs.lstatSync(file).isSymbolicLink()) return false
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return false
    }
    let text = ''
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      // None yet.
    }
    const has = text.split(/\r?\n/).some((l) => {
      const t = l.trim()
      return t === '.evani/' || t === '.evani' || t === '/.evani/' || t === '/.evani'
    })
    if (!has) {
      fs.mkdirSync(info, { recursive: true })
      fs.appendFileSync(file, `${text === '' || /\n$/.test(text) ? '' : '\n'}# Evani.App's own notes folder (never committed)\n${EVANI_EXCLUDE_LINE}\n`)
    }
    done.add(key)
    return true
  } catch {
    return false
  }
}

/** Tests: forget which projects were done. */
export function forgetExcluded(): void {
  done.clear()
}
