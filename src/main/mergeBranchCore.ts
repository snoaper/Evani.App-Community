// What a helper's merge really brings in, by git (mergeGateCore.ts withBranchChanges): the files the merged branch
// changes since its merge base with the branch it goes into, and when the last real one of them (no notes, docs or
// scratch files) changed on disk in the worktree that has that branch checked out. A helper that changed files only with
// shell commands showed the gate no change before (2026-11-23). Read off the main thread (asyncGit, fs.promises), bounded.
// No Electron: tests/mergeGateGitChanges.test.mjs runs it on a throwaway repo.

import fs from 'node:fs'
import path from 'node:path'
import type { GitRunAsync } from './mergedCommitCore'
import { realChangeIn, type BranchChanges, type GitMerge } from './mergeGateCore'

const MAX_FILES = 5000 // files whose times are read (all of them still count as changes)
const AT_ONCE = 64

type Stat = (file: string) => Promise<{ mtimeMs: number }>

// The ref a merge names: a branch, a tag or a commit. Never an option, or a message's words (`-m "…"`: words() keeps a
// quoted message as one word, with its spaces).
const refLike = (w: string): boolean => !!w && !w.startsWith('-') && !/\s/.test(w)

/**
 * The files the merges bring in (`git diff --name-only HEAD...<ref>` where each runs; `git merge --continue`: MERGE_HEAD),
 * and when the last real one changed in `worktree` (a deleted file: its folder's time). Null when git couldn't say for
 * any of them (no ref it knows, a timeout): the gate then judges the helper's steps alone, as before.
 */
export async function branchChangesAsync(gitAt: (dir: string) => GitRunAsync, merges: readonly GitMerge[], worktree: string | null, stat: Stat = (f) => fs.promises.stat(f)): Promise<BranchChanges | null> {
  const files = new Set<string>()
  let known = false
  for (const m of merges) {
    const git = gitAt(m.dir)
    for (const ref of m.finishes ? ['MERGE_HEAD'] : (m.names ?? []).filter(refLike)) {
      const r = await git(['diff', '--name-only', '-z', '--no-renames', `HEAD...${ref}`, '--'])
      if (r.code !== 0 || !r.final) continue
      known = true
      for (const f of r.out.split('\0')) if (f.trim()) files.add(f)
    }
  }
  if (!known) return null
  const list = [...files]
  return { files: list, lastChangeAt: worktree ? await lastChangeIn(worktree, list, stat) : null }
}

// When the last real one of `files` changed in `root` (ms), or null when none could be read.
async function lastChangeIn(root: string, files: readonly string[], stat: Stat): Promise<number | null> {
  const real = files.map((f) => path.resolve(root, f)).filter((f) => realChangeIn(root, f)).slice(0, MAX_FILES)
  let last: number | null = null
  const timeOf = async (file: string): Promise<number | null> => {
    try {
      return (await stat(file)).mtimeMs
    } catch {
      // Deleted on the branch: when its folder last changed (an entry removed), if the folder is still there.
      try {
        return (await stat(path.dirname(file))).mtimeMs
      } catch {
        return null
      }
    }
  }
  for (let i = 0; i < real.length; i += AT_ONCE) {
    for (const t of await Promise.all(real.slice(i, i + AT_ONCE).map(timeOf))) if (t !== null && (last === null || t > last)) last = t
  }
  return last
}
