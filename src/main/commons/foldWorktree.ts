// Evani.commons: the fold's own worktree, kept healthy (2026-11-24, column 90: five folds failed with "git worktree
// failed: Preparing worktree (detached HEAD …) fatal: '<project>/.evani/worktrees/commons-fold' is a missing but locked
// worktree; use 'add -f -f' to override, or 'unlock' and 'prune' or 'remove' to clear").
//
// The engine's `commons fold` makes its worktree at `<project>/.evani/worktrees/commons-fold` and locks it while it
// works. When a fold died, or the folder was tidied away, git kept a locked registration for a folder that was gone, and
// every later `git worktree add` refused. Evani.App now:
//   1. before a fold, takes git's entry for THAT ONE path if it is missing or prunable (unlock, then remove that entry);
//   2. after a fold, however it ended (done, refused, waited, timed out, threw), removes and unlocks that one worktree;
//   3. when a fold was refused only because of the stale entry, heals it and runs the fold once more; the first,
//      failed run is not a try of the round.
// Only the fold's own path is ever named to git: never `git worktree prune` (it takes every prunable entry) and never
// any other worktree. A fold that WAITS because another fold holds the engine's lock is the one case left alone after
// the run: the worktree there is that other fold's. No Electron here.

import fs from 'node:fs'
import path from 'node:path'
import type { GitRun } from './adapters.ts'

// Where the engine makes the fold's worktree, in the project's main folder.
export const FOLD_WORKTREE = ['.evani', 'worktrees', 'commons-fold'] as const
export const foldWorktreePath = (projectDir: string): string => path.join(projectDir, ...FOLD_WORKTREE).replace(/\\/g, '/')

// What git says when the fold's worktree registration is stale (the words of the live fault, and the same fault's other
// spellings: a folder that is gone but still registered, or one that is registered but already there).
export const STALE_WORKTREE_WORDS = /missing but locked worktree|is a missing but locked|is locked,? use 'add -f -f'|already registered worktree|is a missing but registered worktree|worktree.{0,80}already (?:exists|checked out|registered)/i

export interface FoldWorktreeEntry {
  path: string
  locked: boolean
  prunable: boolean
}

// A path as one spelling: the longest part of it that exists is resolved (so a Windows short name, EXAMPL~1, and the
// long one git prints are the same), the rest is kept as written; slashes forward, and no case on Windows.
const norm = (p: string): string => {
  let head = path.resolve(p)
  const rest: string[] = []
  for (;;) {
    try {
      head = fs.realpathSync.native(head)
      break
    } catch {
      const up = path.dirname(head)
      if (up === head) break
      rest.unshift(path.basename(head))
      head = up
    }
  }
  const s = path.join(head, ...rest).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? s.toLowerCase() : s
}

// `git worktree list --porcelain` as entries: "worktree <path>", then flag lines ("locked [reason]", "prunable …"), a
// blank line between entries.
export function parseWorktrees(text: string): FoldWorktreeEntry[] {
  const out: FoldWorktreeEntry[] = []
  let cur: FoldWorktreeEntry | null = null
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.replace(/\0/g, '')
    if (l.startsWith('worktree ')) {
      cur = { path: l.slice('worktree '.length).trim(), locked: false, prunable: false }
      out.push(cur)
    } else if (cur && (l === 'locked' || l.startsWith('locked '))) cur.locked = true
    else if (cur && (l === 'prunable' || l.startsWith('prunable '))) cur.prunable = true
    else if (l.trim() === '') cur = null
  }
  return out
}

export interface FoldWorktrees {
  // Takes the fold worktree's registration when its folder is missing or git calls it prunable. True: an entry was taken.
  heal(): Promise<boolean>
  // Takes the fold worktree away whatever it is (folder and registration). True: one was there.
  clean(): Promise<boolean>
  // Whether an engine refusal's words are this stale entry.
  isStale(words: string): boolean
}

export function foldWorktrees(projectDir: string, run: GitRun): FoldWorktrees {
  const where = foldWorktreePath(projectDir)
  const git = (args: string[]): ReturnType<GitRun> => run(projectDir, args).catch(() => ({ code: null, out: '' }))
  const mine = async (): Promise<FoldWorktreeEntry | null> => {
    const r = await git(['worktree', 'list', '--porcelain'])
    if (r.code !== 0) return null
    return parseWorktrees(r.out).find((e) => norm(e.path) === norm(where)) ?? null
  }
  // Unlock and remove this one entry. `-f -f` is what git asks for a locked one; the unlock first keeps it plain.
  const take = async (e: FoldWorktreeEntry): Promise<void> => {
    if (e.locked) await git(['worktree', 'unlock', e.path])
    // Never `git worktree prune`: it takes every prunable entry, other helpers' too. Naming the path takes only this one.
    await git(['worktree', 'remove', '--force', '--force', e.path])
    // A fold killed halfway through `git worktree add` leaves the entry locked "initializing", with an empty index.lock
    // in its admin folder and no worktree folder (column 90). `remove -f -f` clears that; if git still lists the entry
    // (it could not), the one admin folder whose gitdir names this path is taken by hand, checked to be inside
    // <common dir>/worktrees first. No other entry is read for anything but its gitdir.
    if ((await mine()) !== null) await dropAdmin()
  }
  const dropAdmin = async (): Promise<void> => {
    const c = await git(['rev-parse', '--git-common-dir'])
    if (c.code !== 0 || !c.out.trim()) return
    const root = path.resolve(projectDir, c.out.trim().split(/\r?\n/)[0])
    const base = path.join(root, 'worktrees')
    let names: string[] = []
    try {
      names = fs.readdirSync(base)
    } catch {
      return
    }
    for (const name of names) {
      const dir = path.join(base, name)
      if (path.dirname(dir) !== base) continue
      try {
        const gitdir = fs.readFileSync(path.join(dir, 'gitdir'), 'utf8').trim()
        if (norm(gitdir.replace(/\/\.git$/i, '')) !== norm(where)) continue
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        // Not this one, or already gone.
      }
    }
  }
  return {
    isStale: (words) => STALE_WORKTREE_WORDS.test(words),
    async heal() {
      const e = await mine()
      if (e === null) return false
      const gone = e.prunable || !fs.existsSync(e.path)
      if (!gone) return false
      await take(e)
      return true
    },
    async clean() {
      const e = await mine()
      if (e === null) return false
      await take(e)
      return true
    }
  }
}
