// Evani.commons: the last gate before any path builds, loads or folds in a package's code (docs/evani-commons.md 2.5;
// the independent security review of 10 Dec 2026, N1 and N2). Electron-free: Load in Evani.dev (commonsLoadCore.ts),
// the free-fly check (commons/fly.ts), the fold of a live version (commons/sync.ts) and the re-pack (commons/index.ts)
// all come through here, so each refuses exactly what the website's own check refuses.
//
//   packageToBuild   the package folder read as plain files only (no link, no name a package may not hold), its code
//                    held to every code rule (packageCodeProblems), and the engine part of its patch to apply
//   gitAgrees        just before `git apply`: git's own account of the exact file to apply (`git apply --numstat
//                    --summary`, in a clean environment: no system or global git config, outside any repository) held
//                    to what the check read, so a patch git reads differently from the check is never applied
//   cargoBefore,     around `git apply` in an engine copy: each Cargo.toml the patch changes, read before and after,
//   cargoAfterProblem  changed only inside [features] (cargoChangeProblem): the engine's own copy, which no base copy or
//                    hunk header of the package can steer
//   cargoMergeProblem  the same for a path that merges rather than applies (the fold, the re-pack): the checkout's copy
//                    against the patch as `git apply` places it, else its clean three-way merge from the base copy
//
// The trust boundary is the check's (platform/protocol/commonsPatch.ts, top): it keeps added code from compile-time
// reads, build scripts, macros of its own, linking, unsafe code, processes, files, the network and the browser; it can't
// make another maker's Rust harmless in every way. Where a path builds another maker's code natively, that stays
// someone else's code.

import fs from 'node:fs'
import path from 'node:path'
import { cargoChangeProblem, commonsFolderProblem, commonsPathProblem, gitTouchProblem, GIT_TOUCH_ARGS, MAX_COMMONS_FILES, MAX_COMMONS_TOTAL_BYTES, PACKAGE_FILES, packageCodeProblems, serverBuildPatch, splitPatch, type PatchFile } from '../../platform/protocol/commons.ts'
import { applyPatch, rebaseMerge, type PackageCode } from '../../platform/protocol/commonsRebase.ts'
import type { ZipFile } from '../../platform/protocol/strictZip.ts'

// An empty config file git can read: git can't open Node's os.devNull on Windows ("unable to access"), so NUL there.
export const GIT_NO_CONFIG = process.platform === 'win32' ? 'NUL' : '/dev/null'
// git with nothing of this PC's own set-up: no system or global config (no hooks path, aliases, filters or attributes
// from there), no prompt, no optional locks. Callers add GIT_CEILING_DIRECTORIES for their own folder.
export const GIT_CLEAN_ENV: Readonly<Record<string, string>> = Object.freeze({
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_SYSTEM: GIT_NO_CONFIG,
  GIT_CONFIG_GLOBAL: GIT_NO_CONFIG,
  GIT_ATTR_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0'
})

type ReadFs = Pick<typeof fs, 'readdirSync' | 'readFileSync'>

// The package folder's files: plain files only, each a name a package may hold, within the package's limits. Throws
// plain words otherwise.
export function readPackageDir(dir: string, f: ReadFs = fs): ZipFile[] {
  const out: ZipFile[] = []
  let total = 0
  const walk = (abs: string, rel: string): void => {
    for (const e of f.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isSymbolicLink()) throw new Error(`${r} is a link; a package holds plain files only`)
      if (e.isDirectory()) {
        const why = commonsFolderProblem(r)
        if (why) throw new Error(why)
        walk(path.join(abs, e.name), r)
        continue
      }
      if (!e.isFile()) throw new Error(`${r} isn’t a plain file`)
      const why = commonsPathProblem(r)
      if (why) throw new Error(why)
      const body = f.readFileSync(path.join(abs, e.name)) as Buffer
      total += body.length
      if (out.length >= MAX_COMMONS_FILES || total > MAX_COMMONS_TOTAL_BYTES) throw new Error('the package is bigger than a package may be')
      out.push({ path: r, body })
    }
  }
  walk(dir, '')
  return out
}

export interface ToBuild {
  files: ZipFile[]
  // The whole patch, exactly as checked ("" when the package changes no code).
  patch: string
  // Its engine part, the one a render or Load build applies (everything but the dev scene), and its files as read.
  engine: string
  engineFiles: PatchFile[]
}

// The package in `dir`, checked as every build path checks it, or the first reason it can't be built (plain words; the
// count of any further reasons after it).
export function packageToBuild(dir: string, f: ReadFs = fs): ToBuild | { problem: string } {
  let files: ZipFile[]
  try {
    files = readPackageDir(dir, f)
  } catch (e) {
    return { problem: `its package can’t be read as a package: ${(e as Error).message}` }
  }
  const problems = packageCodeProblems(files)
  if (problems.length) return { problem: `its code doesn’t pass Evani.commons’s checks: ${problems[0]}${problems.length > 1 ? ` (and ${problems.length - 1} more)` : ''}` }
  const body = files.find((x) => x.path === PACKAGE_FILES.patch)?.body
  const patch = body ? body.toString('utf8') : ''
  try {
    const engine = serverBuildPatch(patch)
    return { files, patch, engine, engineFiles: splitPatch(engine) }
  } catch (e) {
    return { problem: `its code doesn’t pass Evani.commons’s checks: ${(e as Error).message}` }
  }
}

export interface GitRun {
  (command: string, args: string[], o: { cwd: string; env?: Record<string, string>; timeoutMs: number }): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }>
}

// Just before `git apply <file>`: git's own reading of that very file, held to the files the check read (null: they
// agree). `cwd`: a folder of Evani.App's own outside any repository (git looks no higher than it).
export async function gitAgrees(run: GitRun, file: string, files: readonly PatchFile[], cwd: string, timeoutMs: number): Promise<string | null> {
  const r = await run('git', [...GIT_TOUCH_ARGS, file], { cwd, env: { ...GIT_CLEAN_ENV, GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(cwd)) }, timeoutMs })
  if (r.code !== 0) return `git couldn’t read the patch (${(r.stderr || r.error || 'no reason given').trim().split('\n')[0].slice(0, 200)})`
  return gitTouchProblem(r.stdout, files)
}

export const isCargo = (p: string): boolean => p === 'Cargo.toml' || p.endsWith('/Cargo.toml')
const readText = (abs: string, f: Pick<typeof fs, 'readFileSync'>): string => {
  try {
    return (f.readFileSync(abs) as Buffer).toString('utf8')
  } catch {
    return ''
  }
}

// Just before `git apply` in the engine copy `root`: each Cargo.toml the patch changes, as that copy holds it ("" when it
// has none).
export function cargoBefore(root: string, files: readonly PatchFile[], f: Pick<typeof fs, 'readFileSync'> = fs): Map<string, string> {
  return new Map(files.filter((x) => isCargo(x.path)).map((x) => [x.path, readText(path.join(root, ...x.path.split('/')), f)]))
}

// Just after it, before anything builds: each of them changed only inside [features] (cargoChangeProblem), or the first
// reason. The build path stops on a reason; its throwaway engine copy goes with it.
export function cargoAfterProblem(root: string, before: ReadonlyMap<string, string>, f: Pick<typeof fs, 'readFileSync'> = fs): string | null {
  for (const [p, was] of before) {
    const why = cargoChangeProblem(p, was, readText(path.join(root, ...p.split('/')), f))
    if (why) return why
  }
  return null
}

// A path that merges a package's change into a checkout instead of `git apply` (the fold, whose importer merges from the
// base copy; the re-pack): each Cargo.toml it changes, `read` from the checkout (null: not there), against what the change
// makes of it: the patch as `git apply` places it, else its clean three-way merge from the package's base copy. Changed
// only inside [features], or the first reason. A change that neither places nor merges cleanly changes nothing there: the
// importer folds nothing it can't merge (its fold conflict goes to a round of this PC's own), and the re-pack refuses it
// (rebaseMerge, the merge both mirror), so it is theirs to stop, not a refusal of the package here.
export function cargoMergeProblem(code: Pick<PackageCode, 'paths' | 'patches' | 'base' | 'after'>, read: (p: string) => Buffer | null): string | null {
  for (const p of code.paths) {
    const fp = code.patches.get(p)
    if (!isCargo(p) || fp === undefined) continue
    let here = read(p)
    // A Windows checkout's CRLF copy, read as git holds it (the re-pack's own rule).
    if (here !== null && here.includes(13)) here = Buffer.from(here.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
    const applied = applyPatch(here, fp, { exact: false })
    let made: Buffer | null
    if (!('fail' in applied)) made = applied.body
    else {
      const m = rebaseMerge(p, fp.status, code.base.get(p) ?? null, here, code.after.get(p) ?? null)
      if ('problem' in m) continue
      made = m.body
    }
    const why = cargoChangeProblem(p, here === null ? '' : here.toString('utf8'), made === null ? '' : made.toString('utf8'))
    if (why) return why
  }
  return null
}
