// Evani.App's own work folder on this PC for big build and test output, kept OUTSIDE the project
// folder so agents' file searches stay fast (docs/refactor/stage4-audit.md fault 13, N2; the owner's
// decision of 2026-10-28, relayed by the orchestrator: "Yes, move them out").
//
//   %LOCALAPPDATA%\Evani.App-dev\<checkout folder name>-<8 hex of its full path>\<name>
//   (elsewhere: $XDG_CACHE_HOME or ~/.cache, then evani-app-dev/...)
//
// One folder per checkout, so the main folder and each worktree never share scratch. EVANI_DEV_WORK
// names another base. Never inside the live app's folders (%LOCALAPPDATA%\Evani.App, %APPDATA%\Evani.App,
// or their Beta): refused. Small screenshots and logs still go to the project's .evani/shots and
// .evani/tmp (src/shared/evaniDir.ts); this is for copies of the repo, builds and other bulk.
//
// Users: tests/releaseGate.test.mjs; package.mjs's test builds and the Windows Sandbox tests' folders
// (rust-shell/scripts/workDirs.mjs, moved out after Stage 2 merged: docs/refactor/DECISIONS.md, 2026-10-28).
// Tests: tests/devWork.test.mjs, tests/workDirs.test.mjs.

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { recordMade } from './fileRecord.mjs'

const LIVE_NAMES = ['Evani.App', 'Evani.App Beta']

function inside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

// The folder that holds every checkout's work folder (not created): one of the places Disk clean-up may clean
// (src/main/diskContainCore.ts), and where test runs keep their temp files (`test-tmp/<run>`, scripts/test.mjs).
export function devWorkBase(env = process.env) {
  return env.EVANI_DEV_WORK
    ? path.resolve(env.EVANI_DEV_WORK)
    : env.LOCALAPPDATA
      ? path.join(env.LOCALAPPDATA, 'Evani.App-dev')
      : path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'evani-app-dev')
}

// Who is making something, for the record (scripts/fileRecord.mjs): the script that runs, and its helper's session.
export function madeBy(env = process.env) {
  const script = path.basename(String(process.argv[1] ?? '')).replace(/\.[cm]?js$/i, '')
  return { by: env.EVANI_MADE_BY || (script ? `script:${script}` : 'a script'), ...(env.CLAUDE_CODE_SESSION_ID ? { job: env.CLAUDE_CODE_SESSION_ID } : {}) }
}

// The base for this checkout (not created).
export function devWorkRoot(repoRoot, env = process.env) {
  const repo = path.resolve(repoRoot)
  const id = `${path.basename(repo).replace(/[^A-Za-z0-9._-]+/g, '-') || 'repo'}-${crypto.createHash('sha256').update(repo.toLowerCase()).digest('hex').slice(0, 8)}`
  const base = devWorkBase(env)
  const root = path.join(base, id)
  const live = [env.LOCALAPPDATA, env.APPDATA].filter(Boolean).flatMap((d) => LIVE_NAMES.map((n) => path.join(d, n)))
  const hit = live.find((l) => inside(root, l))
  if (hit) throw new Error(`The dev work folder (${root}) would be inside the live app's folder ${hit}; set EVANI_DEV_WORK elsewhere.`)
  if (inside(root, repo)) throw new Error(`The dev work folder (${root}) would be inside the project folder; it must be outside it.`)
  return root
}

// The merge line's own folder in a checkout's work folder (docs/merge-line.md): its list, lock, gate records and
// checkout. Helpers' worktrees live in the same work folder under names of their tasks, so the line's name starts with
// "_": a worktree called "merge-line" (the one the line was built in) must never be the line's folder too.
export const MERGE_LINE_FOLDER = '_merge-line'

// <base>/<name>, made if missing, and noted in the checkout's record of what was made (`<repo>/.evani/files.jsonl`),
// so Disk clean-up knows who made it and when it may go.
export function devWorkDir(repoRoot, name, env = process.env) {
  const safe = String(name).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '') || 'work'
  const dir = path.join(devWorkRoot(repoRoot, env), safe)
  fs.mkdirSync(dir, { recursive: true })
  recordMade(repoRoot, { path: dir, category: 'dev-work', purpose: `work folder "${safe}"`, ...madeBy(env) }, { env })
  return dir
}

// Let code copied into `dir` find the project's packages (Node looks for node_modules in parent
// folders): a junction (a symlink off Windows) `<dir>/node_modules` -> `<repo>/node_modules`. Removing
// `dir` later removes the link only, never the packages.
// A checkout of the repo (a worktree, the merge line's own) also gets `<dir>/platform/node_modules` ->
// `<repo>/platform/node_modules`: the website's own install, gitignored, which tests of the website's code need
// (tests/scenesGuardServer.test.mjs imports platform/server/src/scenesLambda.ts, which needs @aws-sdk). Without it that
// test could not load in any checkout but the project folder, and the merge line called it "red on the main branch"
// (10 Dec 2026). Only where `<dir>/platform` is there and has no node_modules of its own; a real install is never touched.
export function linkPackages(dir, repoRoot) {
  const link = path.join(dir, 'node_modules')
  const target = path.join(path.resolve(repoRoot), 'node_modules')
  if (!sameFolder(link, target)) fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  linkPlatformPackages(dir, repoRoot)
  return link
}

/** `<dir>/platform/node_modules` -> `<repo>/platform/node_modules` (above); true when it is there now. */
export function linkPlatformPackages(dir, repoRoot) {
  const link = path.join(dir, 'platform', 'node_modules')
  const target = path.join(path.resolve(repoRoot), 'platform', 'node_modules')
  if (sameFolder(link, target)) return true
  if (!fs.existsSync(path.dirname(link)) || !fs.existsSync(target)) return false
  try { fs.lstatSync(link); return false } catch { /* nothing there: link it */ }
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  return true
}

/** The project folder a worktree belongs to (git's common folder's parent); null when git can't say. */
export function mainCheckoutOf(dir) {
  const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
  const common = r.status === 0 ? String(r.stdout).trim() : ''
  return common && path.basename(common) === '.git' ? path.dirname(common) : null
}

function sameFolder(a, b) {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b)
  } catch {
    return false // not there yet
  }
}
