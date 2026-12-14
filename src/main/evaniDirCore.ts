// The one `.evani/` folder in a project (no Electron): make it self-ignoring and hand out the
// folders under it. Names and the layout: src/shared/evaniDir.ts. Decisions: docs/disk-cleanup.md.
// Moving old `.evani-tmp-*` / `.evani-shot-*` folders in: src/main/evaniMoveCore.ts.
// Tests: tests/evaniDir.test.mjs (temp folders only).
//
// `.evani/` holds a `.gitignore` of `*` (nothing in it is ever committed; the project's own
// .gitignore is never edited) and a CACHEDIR.TAG (backup tools skip it). Both are written only
// when missing, so two programs starting at once can't clash.

import fs from 'node:fs'
import path from 'node:path'
import {
  CACHEDIR_TAG,
  CACHEDIR_TAG_NAME,
  EVANI_DIR,
  EVANI_GITIGNORE,
  EVANI_SEARCH_IGNORE,
  EVANI_SEARCH_IGNORE_NAME,
  EVANI_SUBDIR,
  evaniLabel,
  type EvaniKind
} from '../shared/evaniDir'
import { recordMade } from '../../scripts/fileRecord.mjs'

function writeIfMissing(file: string, text: string): void {
  try {
    fs.writeFileSync(file, text, { flag: 'wx' })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
}

// A .gitignore that exists but doesn't ignore everything (something else made `.evani/` first)
// gets the line added, so what's in it can still never be committed.
function ensureIgnoresAll(file: string): void {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return
  }
  if (text.split(/\r?\n/).some((l) => l.trim() === '*')) return
  fs.appendFileSync(file, `${text === '' || /\n$/.test(text) ? '' : '\n'}*\n`)
}

// Make `<project>/.evani/` (self-ignoring, tagged as a cache) and return its path. Refuses a
// `.evani` that is a link, so nothing is ever written outside the project through it.
export function ensureEvaniRoot(projectRoot: string): string {
  const dir = path.join(projectRoot, EVANI_DIR)
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('.evani is a link to another place, so it was not used')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  fs.mkdirSync(dir, { recursive: true })
  const ignore = path.join(dir, '.gitignore')
  writeIfMissing(ignore, EVANI_GITIGNORE)
  ensureIgnoresAll(ignore)
  writeIfMissing(path.join(dir, CACHEDIR_TAG_NAME), CACHEDIR_TAG)
  writeIfMissing(path.join(dir, EVANI_SEARCH_IGNORE_NAME), EVANI_SEARCH_IGNORE)
  return dir
}

// The search rules (`.evani/.ignore`, N2) in a project that already has a `.evani/` folder, for
// folders made before them. Makes no `.evani/` of its own, never follows a link, never overwrites
// a `.ignore` someone else wrote, and never throws: searches just stay as they were.
export function ensureEvaniSearchRules(projectRoot: string): boolean {
  try {
    const dir = path.join(projectRoot, EVANI_DIR)
    const st = fs.lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) return false
    writeIfMissing(path.join(dir, EVANI_SEARCH_IGNORE_NAME), EVANI_SEARCH_IGNORE)
    return true
  } catch {
    return false
  }
}

// The folder `<project>/.evani/<tmp|shots>/<name>`, made if missing. The one place a folder for
// throwaway files is named; callers never build these paths by hand. It is noted in the project's
// record of what was made (scripts/fileRecord.mjs: who, its category and rule), and it is refused
// when a link on the way would put it outside the project folder (nothing is saved through one).
export function evaniFolder(projectRoot: string, kind: EvaniKind, name: string, by: { by?: string; job?: string; purpose?: string } = {}): string {
  const label = evaniLabel(name)
  const dir = evaniPlace(projectRoot, [EVANI_SUBDIR[kind], label])
  recordMade(projectRoot, { path: dir, category: kind === 'tmp' ? 'scratch' : label === 'progress' ? 'progress-shot' : 'screenshot', by: by.by ?? 'Evani.App', purpose: by.purpose ?? name, ...(by.job ? { job: by.job } : {}) })
  return dir
}

// What evaniFolder makes every folder with: `.evani/` made self-ignoring and tagged as a cache (ensureEvaniRoot), then
// `.evani/<parts>` made, never through a link (each part checked, and its real place must still be in the project).
function evaniPlace(projectRoot: string, parts: readonly string[]): string {
  const root = ensureEvaniRoot(projectRoot)
  const dir = path.join(root, ...parts)
  const outside = (): Error => new Error(`.evani/${parts.join('/')} leads outside the project folder, so it was not used`)
  // Never made through a link: tmp/ or shots/ (or hold/), or the named folder itself, pointing somewhere else.
  for (let p = dir; p.length > root.length; p = path.dirname(p)) {
    try {
      if (fs.lstatSync(p).isSymbolicLink()) throw outside()
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
  }
  fs.mkdirSync(dir, { recursive: true })
  const realRoot = fs.realpathSync.native(projectRoot)
  const rel = path.relative(realRoot, fs.realpathSync.native(dir))
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw outside()
  return dir
}

// `<project>/.evani/hold`: Disk clean-up's 2-day hold in a project (src/main/diskHoldCore.ts makeHoldDir), made the
// way evaniFolder makes its folders (so `.evani/` ignores it in git and backup tools skip it, and never through a
// link). Not noted as made: the hold empties itself and the scans never list it.
export function evaniHoldDir(projectRoot: string): string {
  return evaniPlace(projectRoot, ['hold'])
}

// Temp copies, profiles, probe kits, logs: cleared after 3 days (a big one after a day).
export const evaniTmpDir = (projectRoot: string, name: string): string => evaniFolder(projectRoot, 'tmp', name)

// Screenshots, captures, recordings: never cleared by themselves (shared/evaniDir.ts isProjectShotsPath).
export const evaniShotsDir = (projectRoot: string, name: string): string => evaniFolder(projectRoot, 'shot', name)
