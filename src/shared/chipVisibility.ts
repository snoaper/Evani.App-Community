// Which file buttons (chips) the strip under a row of steps shows (components/ArtifactBar.tsx).
//
// The owner's rule of 2026-11-13 (see REPO-17). So a chip shows only a file the user can open and that stays:
//   - an address on this computer: always (it is checked when clicked);
//   - a working file the clean-up will remove (a picture, video, archive... in `.evani/tmp`, the system temp folder,
//     a test run's folder): never, kept copy or not. Screenshots in `.evani/shots` stay: they are made for the owner
//     to look at (WORK-18), and helpers' ones are kept with the conversation;
//   - a file with a copy kept with the conversation (keptPicturesCore.ts): yes;
//   - a file that is gone with no kept copy (a helper's list says so, or a click found it gone): never, and no
//     "no longer available" chip or note either;
//   - a helper's file the main process listed and did not mark gone: yes;
//   - any other file (named in the main chat's own steps): only once the main process has seen it is there
//     (artifact:present); until then, or when it isn't, no chip.
// Display only: nothing here keeps, moves or deletes a file.
//
// The hook for the artefact lifecycle verdicts (a later job): `transientPath` is where a firm "will be removed" verdict
// for a file should be fed in, so the chip strip follows the same verdict as Disk clean-up.
//
// Pure, no Electron: tests/chipVisibility.test.mjs.

import type { Artifact } from './artifacts'
import { looksLikeNotes } from './diskRetention'

const slash = (p: string): string => p.replace(/\\/g, '/')

// The scratch places whose bulk is removed by the clean-up's own rules (docs/disk-cleanup.md, `scratch` and
// `test-scratch`; Evani.App's own work folder's test runs; the system temp folder).
const SCRATCH_DIR = [
  /(?:^|\/)\.evani\/tmp\//i, // <project>/.evani/tmp/<name>/ (src/shared/evaniDir.ts)
  /(?:^|\/)\.evani-tmp-[^/]+\//i // the older loose folders, still cleaned (diskRetention.ts)
]
const SYSTEM_TEMP = [
  /^[a-z]:\/users\/[^/]+\/appdata\/local\/temp\//i, // %TEMP% on Windows
  /^[a-z]:\/(?:windows\/)?temp\//i,
  /^\/tmp\//i, // Git Bash and Unix temp
  /(?:^|\/)evani\.app-dev\/[^/]+\/test-tmp\//i // the test runs' folders in the dev work folder (scripts/devWork.mjs)
]

// A file the clean-up treats as a working file due to go: anything in the system temp folder or a test run's folder,
// and bulk (a picture, video, sound, archive, program...) in `.evani/tmp`. A job's small notes there (NOTES.md, a
// log, a results file) are kept until the owner ticks them, so they keep their chip.
export function transientPath(p: string | undefined): boolean {
  if (!p) return false
  const s = slash(p.trim())
  if (SYSTEM_TEMP.some((r) => r.test(s))) return true
  if (!SCRATCH_DIR.some((r) => r.test(s))) return false
  const name = s.slice(s.lastIndexOf('/') + 1)
  return !looksLikeNotes({ kind: 'file', name, bytes: 0, files: 1 })
}

// `present`: what the main process said about a main-chat file (true: there; false: not there; undefined: not known
// yet). `goneNow`: a click just found the file gone.
export function chipVisible(a: Artifact, present: boolean | undefined, goneNow = false): boolean {
  if (a.kind === 'url' || (!a.path && a.url)) return true
  if (transientPath(a.path)) return false
  if (a.kept) return true
  if (a.gone || goneNow) return false
  if (a.worker) return true
  return present === true
}

// The key the presence of a main-chat file is remembered under (per project: the same words mean another file there).
export const presenceKey = (projectId: string, p: string): string => `${projectId}\n${slash(p).toLowerCase()}`

// The paths whose presence the main process should be asked for: main-chat files not known yet.
export function pathsToCheck(list: readonly Artifact[], known: (path: string) => boolean | undefined): string[] {
  const out: string[] = []
  for (const a of list) {
    if (!a.path || a.worker || a.kept || a.gone || transientPath(a.path)) continue
    if (known(a.path) === undefined && !out.includes(a.path)) out.push(a.path)
  }
  return out
}

// The chips the strip shows, in its order. Empty: the strip isn't drawn at all.
export function visibleArtifacts(list: readonly Artifact[], known: (path: string) => boolean | undefined, goneKeys: ReadonlySet<string> = new Set()): Artifact[] {
  return list.filter((a) => chipVisible(a, a.path ? known(a.path) : undefined, goneKeys.has(a.key)))
}
