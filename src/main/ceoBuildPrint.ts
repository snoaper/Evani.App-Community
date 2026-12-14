// CEO mode (OWN-13): one fingerprint for the whole build Restart & update would install from a folder (the fifth
// review's S5). An update retried while it is on hold, whose build differs in any way from the one at the owner's click,
// waits for his click again (pauseControl.ts, src/shared/ceoGuardFiles.ts heldRetryNeedsOwner).
//
// What it covers, so nothing changed after his click goes in unseen:
// - the commit the folder is on (a commit made since changes it);
// - every change to a tracked file, staged or not (`git diff HEAD`, binary files included);
// - every untracked file git doesn't ignore, by its content (by size and time above 8 MB);
// - ignored files inside the app's own source folders (src, scripts, resources), which the build would still read;
// - the installed packages' own record (node_modules/.package-lock.json), so an install since his click counts too.
// Build outputs and scratch folders git ignores (out, node_modules' files, rust-shell/target and .tmp-*) are made by the
// build itself and aren't read.
//
// Fail closed: anything it can't read (not a git folder, git missing, a file it can't open) gives undefined, and a held
// retry then waits for him. Electron-free (Node built-ins and boundedRunCore.ts), so tests/ceoModeReview5.test.mjs runs it
// on a throwaway repo.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { gitBytes, gitEnvironment } from './boundedRunCore'

const GIT_TIMEOUT_MS = 30_000
const MAX_DIFF_BYTES = 256 << 20
const CONTENT_LIMIT = 8 << 20
const SOURCE_DIRS = ['src', 'scripts', 'resources']

// Evani.App's own read-only git calls run nothing the folder's config or hooks name (the sixth review's S2): no file
// monitor (core.fsmonitor), no hooks (a hooks folder that doesn't exist), no pager; the diff below also passes
// --no-ext-diff and --no-textconv.
export const OWN_GIT_FLAGS = ['--no-optional-locks', '--no-pager', '-c', 'core.quotepath=off', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=.evani-no-hooks', '-c', 'core.untrackedCache=false']

// Through Evani.App's own bounded git runner with its clean environment (boundedRunCore.ts gitBytes, gitEnvironment), so
// an inherited GIT_DIR or GIT_WORK_TREE can't point it at another repository (tests/gitRunners.test.mjs). A failed,
// timed-out or cut-off run rejects: the fingerprint is then undefined and a held retry waits for him (fail closed).
async function gitCall(cwd: string, args: string[], timeoutMs: number): Promise<Buffer> {
  const r = await gitBytes([...OWN_GIT_FLAGS, ...args], { cwd, env: gitEnvironment(), maxBytes: MAX_DIFF_BYTES, timeoutMs })
  if (r.code !== 0 || r.cut) throw new Error(`git ${args[0] ?? ''} ${r.cut ? 'gave too much output' : r.code === 124 ? `took longer than ${Math.round(timeoutMs / 1000)} s` : `exited ${r.code}`}: ${r.err.slice(0, 200)}`)
  return r.out
}

export interface FingerprintOptions {
  // Each git call's limit (default 30 s). The CEO-mode test gives its own test limit: in the merge line's loaded runs a git
  // process took about 10 s and one call ran past 30 s, so the fingerprint failed closed (9 Dec 2026).
  gitTimeoutMs?: number
  // Told why, when the fingerprint is undefined (a call timed out, git failed, a file couldn't be read).
  onFail?: (why: string) => void
}

const nulList = (b: Buffer): string[] => b.toString('utf8').split('\0').filter(Boolean).sort()

async function fileMark(dir: string, rel: string): Promise<string> {
  const full = path.join(dir, rel)
  const st = await fs.promises.lstat(full)
  if (st.isSymbolicLink()) return `link:${await fs.promises.readlink(full)}`
  if (!st.isFile()) return `kind:${st.isDirectory() ? 'dir' : 'other'}`
  if (st.size > CONTENT_LIMIT) return `big:${st.size}:${Math.round(st.mtimeMs)}`
  return `sha256:${createHash('sha256').update(await fs.promises.readFile(full)).digest('hex')}`
}

/** The whole build in one fingerprint (see the header), or undefined when any part can't be read (fail closed). */
export async function ceoBuildFingerprint(dir: string, { gitTimeoutMs = GIT_TIMEOUT_MS, onFail }: FingerprintOptions = {}): Promise<string | undefined> {
  const git = (cwd: string, args: string[]): Promise<Buffer> => gitCall(cwd, args, gitTimeoutMs)
  try {
    const h = createHash('sha256')
    const part = (name: string, value: string | Buffer) => {
      h.update(`\u0000${name}\u0000${typeof value === 'string' ? value.length : value.byteLength}\u0000`)
      h.update(value)
    }
    part('head', (await git(dir, ['rev-parse', '--verify', 'HEAD'])).toString('utf8').trim())
    part('diff', await git(dir, ['diff', 'HEAD', '--binary', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames']))
    for (const rel of nulList(await git(dir, ['ls-files', '--others', '--exclude-standard', '-z']))) part(`new:${rel}`, await fileMark(dir, rel))
    const sources = SOURCE_DIRS.filter((d) => fs.existsSync(path.join(dir, d)))
    if (sources.length) {
      for (const rel of nulList(await git(dir, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...sources])))
        part(`ignored:${rel}`, await fileMark(dir, rel))
    }
    let installed = '<none>'
    try {
      installed = await fileMark(dir, path.join('node_modules', '.package-lock.json'))
    } catch {
      // No packages installed there.
    }
    part('installed', installed)
    return h.digest('hex')
  } catch (e) {
    onFail?.(String((e as Error)?.message ?? e))
    return undefined
  }
}
