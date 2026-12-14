// The file register's listing of what git does not track in a project (no Electron): how files a shell command made are
// caught. Listed at a job's start and at its end (and once at the backfill), so a new path is put down to the jobs that
// were working in between (src/main/fileRegisterCore.ts applyListing).
//
// Two git listings, each folding a wholly new folder into one line (--directory), so the list stays small:
//   git ls-files --others --exclude-standard --directory --no-empty-directory   untracked, not ignored (uncommitted work)
//   git ls-files --others --ignored --exclude-standard --directory              ignored (build output, scratch, packages)
// `.evani/` ignores itself, so git names it once: its own folders are opened one level down (`.evani/tmp/<name>`,
// `.evani/shots/<name>`, `.evani/shots/progress/<task>`), the way Evani.App hands them out; the rest of `.evani/` is the
// project's records and never on the register. Plus the children of this checkout's work folder (scripts/devWork.mjs),
// as `work:<name>`: side worktrees, test copies and builds a job made there.
// Read only: nothing is changed, a link is never followed. A failed listing is null (never "nothing is there").

import fs from 'node:fs'
import path from 'node:path'
import { WORK_PREFIX, isRegisterOwn } from '../shared/fileRegister'
import type { ListedPath } from './fileRegisterCore'

export type GitRun = (args: readonly string[], cwd: string) => Promise<string>

export const LIST_UNTRACKED = ['-c', 'core.quotepath=off', 'ls-files', '--others', '--exclude-standard', '--directory', '--no-empty-directory', '-z'] as const
export const LIST_IGNORED = ['-c', 'core.quotepath=off', 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'] as const
const LISTED_MAX = 50_000 // past this a listing is cut (the rest is caught by the next one)

// Claude's own folder and git's: never on the register.
const SKIP = /^(\.git|\.claude)(\/|$)/i

export function parseLsFiles(out: string, ignored: boolean): ListedPath[] {
  const res: ListedPath[] = []
  for (const raw of out.split('\0')) {
    if (!raw) continue
    const dir = raw.endsWith('/')
    const key = dir ? raw.slice(0, -1) : raw
    if (!key || SKIP.test(key)) continue
    res.push({ key, kind: dir ? 'dir' : 'file', ignored })
    if (res.length >= LISTED_MAX) break
  }
  return res
}

const childrenOf = (dir: string): { name: string; dir: boolean }[] => {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => !d.isSymbolicLink())
      .map((d) => ({ name: d.name, dir: d.isDirectory() }))
  } catch {
    return []
  }
}

// `.evani/`'s own folders, one level down, as Evani.App hands them out.
export function evaniPlaces(root: string): ListedPath[] {
  const out: ListedPath[] = []
  const base = path.join(root, '.evani')
  for (const sub of ['tmp', 'shots']) {
    for (const c of childrenOf(path.join(base, sub))) {
      if (sub === 'shots' && c.name.toLowerCase() === 'progress' && c.dir) {
        for (const p of childrenOf(path.join(base, 'shots', 'progress'))) out.push({ key: `.evani/shots/progress/${p.name}`, kind: p.dir ? 'dir' : 'file', ignored: true })
        continue
      }
      out.push({ key: `.evani/${sub}/${c.name}`, kind: c.dir ? 'dir' : 'file', ignored: true })
    }
  }
  return out
}

// The children of this checkout's work folder, as `work:<name>`.
export function workPlaces(workRoot: string | null | undefined): ListedPath[] {
  if (!workRoot) return []
  return childrenOf(workRoot).map((c) => ({ key: `${WORK_PREFIX}${c.name}`, kind: c.dir ? 'dir' : 'file', ignored: true }))
}

// Everything git does not track in the project, or null when git could not list it (not a git folder, git failed).
export async function listUntracked(root: string, run: GitRun, o: { workRoot?: string | null } = {}): Promise<ListedPath[] | null> {
  let plain: string
  let ignored: string
  try {
    plain = await run(LIST_UNTRACKED, root)
    ignored = await run(LIST_IGNORED, root)
  } catch {
    return null
  }
  const out = new Map<string, ListedPath>()
  for (const l of [...parseLsFiles(plain, false), ...parseLsFiles(ignored, true)]) {
    if (isRegisterOwn(l.key) || /^\.evani(\/|$)/i.test(l.key)) continue // `.evani/` is opened below
    out.set(l.key.toLowerCase(), l)
  }
  for (const l of [...evaniPlaces(root), ...workPlaces(o.workRoot)]) out.set(l.key.toLowerCase(), l)
  return [...out.values()]
}
