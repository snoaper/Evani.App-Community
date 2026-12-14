// A project's own work folders (src/shared/safety.ts setWorkFolderSource): the folders where helpers do the owner's
// authorised work besides the project folder itself, so their routine steps there are judged as in-project work
// (no "outside the project" or "can't be undone" card for an edit or a test run in a helper's own worktree):
//   - the project's git worktrees, as git lists them in <project>/.git/worktrees/<name>/gitdir;
//   - Evani.App's dev work folder for the project and for each of those worktrees (scripts/devWork.mjs).
// Read from disk at most every 30 s per project (a new worktree counts within that time), never on a step's slow path
// beyond a few small file reads. No Electron, so tests load it directly (tests/helperRoutineCards.test.mjs).

import fs from 'node:fs'
import path from 'node:path'
import { setWorkFolderSource } from '../shared/safety'
import { devWorkRoot } from '../../scripts/devWork.mjs'
import { worktreeHomes } from './worktreeHomesCore'
import { excludeEvani } from './gitExcludeCore'

const KEEP_MS = 30_000
const cache = new Map<string, { at: number; folders: string[] }>()
const previewCache = new Map<string, { at: number; folders: Promise<string[]> }>()

/** The project's git worktrees (full paths), from its .git folder; none when it isn't a git folder or has none. */
export function worktreesOf(projectPath: string): string[] {
  const dir = path.join(projectPath, '.git', 'worktrees')
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  const out: string[] = []
  for (const name of names) {
    try {
      const gitdir = fs.readFileSync(path.join(dir, name, 'gitdir'), 'utf8').trim()
      if (!gitdir) continue
      const folder = path.dirname(path.resolve(gitdir))
      if (path.isAbsolute(folder) && path.resolve(folder).toLowerCase() !== path.resolve(projectPath).toLowerCase()) out.push(folder)
    } catch {
      // A worktree git no longer has: not a work folder.
    }
  }
  // Noted, so a file a helper changed in one is still found (as its merged copy) once it is removed (worktreeHomesCore.ts).
  worktreeHomes.seen(projectPath, out)
  return out
}

/** The same list read without blocking (promptStageFiles.ts refreshes its kept list with it; PC freezes, 2026-11-18). */
export async function worktreesOfAsync(projectPath: string, remember = true): Promise<string[]> {
  const dir = path.join(projectPath, '.git', 'worktrees')
  let names: string[]
  try {
    names = await fs.promises.readdir(dir)
  } catch {
    return []
  }
  const read = async (name: string): Promise<string | null> => {
    try {
      const gitdir = (await fs.promises.readFile(path.join(dir, name, 'gitdir'), 'utf8')).trim()
      if (!gitdir) return null
      const folder = path.dirname(path.resolve(gitdir))
      return path.isAbsolute(folder) && path.resolve(folder).toLowerCase() !== path.resolve(projectPath).toLowerCase() ? folder : null
    } catch {
      return null
    }
  }
  const out: string[] = []
  // Keep the filesystem pool available for foreground requests on repos with many worktrees.
  for (let at = 0; at < names.length; at += 4) {
    const found = await Promise.all(names.slice(at, at + 4).map(read))
    for (const folder of found) if (folder) out.push(folder)
  }
  if (remember) worktreeHomes.seen(projectPath, out)
  return out
}

/**
 * The project's git worktrees with what each has checked out (its HEAD file: a branch, or a commit when detached), read
 * without blocking. The merge gate finds by it the worktree of the branch a helper merges, wherever it lives (another
 * drive included: E:\evani-wt\…, Evani.Dev 2026-11-23), so its checks are judged against that worktree's work.
 */
export async function worktreeBranchesAsync(projectPath: string): Promise<{ folder: string; branch: string | null; head: string | null }[]> {
  const dir = path.join(projectPath, '.git', 'worktrees')
  let names: string[]
  try {
    names = await fs.promises.readdir(dir)
  } catch {
    return []
  }
  const found = await Promise.all(names.map(async (name) => {
    try {
      const [gitdir, head] = await Promise.all([fs.promises.readFile(path.join(dir, name, 'gitdir'), 'utf8'), fs.promises.readFile(path.join(dir, name, 'HEAD'), 'utf8')])
      const folder = path.dirname(path.resolve(gitdir.trim()))
      if (!gitdir.trim() || path.resolve(folder).toLowerCase() === path.resolve(projectPath).toLowerCase()) return null
      const ref = /^ref:\s*refs\/heads\/(.+)$/m.exec(head.trim())
      return { folder, branch: ref ? ref[1].trim() : null, head: ref ? null : head.trim() || null }
    } catch {
      return null
    }
  }))
  return found.filter((f): f is { folder: string; branch: string | null; head: string | null } => !!f)
}

/** The project's work folders: its worktrees and the dev work folder of each checkout. */
export function workFoldersFor(projectPath: string, now = Date.now()): string[] {
  const key = path.resolve(projectPath).toLowerCase()
  const hit = cache.get(key)
  if (hit && now - hit.at < KEEP_MS) return hit.folders
  const trees = worktreesOf(projectPath)
  // (Git then never shows Evani.App's notes folder as unsaved work in any of its copies: gitExcludeCore.ts. Once per
  // project per run; a project that isn't a git folder is left alone.)
  if (trees.length) excludeEvani(projectPath)
  const folders = withDevFolders(projectPath, trees)
  cache.set(key, { at: now, folders })
  return folders
}

/** Preview authorization needs to read worktree locations, without doing the Git exclude write on that path. */
export function workFoldersForPreview(projectPath: string): Promise<string[]> {
  const key = path.resolve(projectPath).toLowerCase()
  const now = Date.now()
  const hit = previewCache.get(key)
  if (hit && now - hit.at < KEEP_MS) return hit.folders
  const folders = worktreesOfAsync(projectPath, false).then((trees) => withDevFolders(projectPath, trees))
  previewCache.set(key, { at: now, folders })
  return folders
}

function withDevFolders(projectPath: string, trees: string[]): string[] {
  const dev: string[] = []
  for (const checkout of [projectPath, ...trees]) {
    try {
      dev.push(devWorkRoot(checkout))
    } catch {
      // No dev work folder for it (it would sit inside the live app's folders): none.
    }
  }
  return [...trees, ...dev]
}

/** Tests: forget what was read. */
export function forgetWorkFolders(): void {
  cache.clear()
  previewCache.clear()
}

setWorkFolderSource((projectPath) => workFoldersFor(projectPath))
