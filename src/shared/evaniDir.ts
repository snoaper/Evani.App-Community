// The one `.evani/` folder every project gets for Evani.App's and its agents' throwaway files.
// Pure (no fs, no Electron): src/main/evaniDirCore.ts creates the folders and moves old ones,
// src/shared/diskRetention.ts cleans what's in them. Decisions: docs/disk-cleanup.md.
//
//   <project>/.evani/                    a .gitignore holding `*` (so the project's own .gitignore is never
//                                        edited) and a CACHEDIR.TAG (backup tools skip it)
//   <project>/.evani/tmp/<name>/         temp copies, profiles, probe kits, logs   (cleared after 3 days)
//   <project>/.evani/shots/<name>/       screenshots, captures, recordings         (never cleared by itself: the owner's
//                                        tick, or a file a helper marks for removal on the file register)
//
// Before this, every agent made loose top-level folders: `.evani-tmp-<name>` and `.evani-shot-<name>`.
// They are still recognised (retention cleans them, evaniDirCore moves them in), but nothing makes new ones.
//
// The self-ignoring folder with a `.gitignore` of `*` and a CACHEDIR.TAG follows the habit of pytest's
// cache folder (MIT; only the convention is used, no code), see THIRD_PARTY_NOTICES.md.

export const EVANI_DIR = '.evani'

export type EvaniKind = 'tmp' | 'shot'

// The folder under `.evani/` for each kind.
export const EVANI_SUBDIR: Readonly<Record<EvaniKind, string>> = { tmp: 'tmp', shot: 'shots' }

// The text of the .gitignore in `.evani/`: ignore everything, itself included.
export const EVANI_GITIGNORE = '# Made by Evani.App: nothing in this folder is ever committed.\n*\n'

// The `.ignore` in `.evani/` (N2, src/main/searchSkipsCore.ts): for file searches only (ripgrep, which
// Claude Code's Glob and Grep and Codex use, reads `.ignore` and lets it win over .gitignore; git
// never reads it). Screenshots in shots/ stay findable; the big test copies in tmp/ are skipped
// unless a search names a folder inside it.
export const EVANI_SEARCH_IGNORE_NAME = '.ignore'
export const EVANI_SEARCH_IGNORE =
  "# Made by Evani.App: agents' file searches see shots/ but skip the big test copies in tmp/.\n" +
  '# (Git ignores this whole folder through its .gitignore.)\n' +
  '!*\n' +
  '/tmp/\n'

// The standard cache-directory tag (https://bford.info/cachedir/): the first line is the signature.
export const CACHEDIR_TAG_NAME = 'CACHEDIR.TAG'
export const CACHEDIR_TAG_SIGNATURE = 'Signature: 8a477f597d28d172789f06886806bc55'
export const CACHEDIR_TAG =
  `${CACHEDIR_TAG_SIGNATURE}\n` +
  '# This file is a cache directory tag created by Evani.App.\n' +
  '# For information about cache directory tags, see:\n' +
  '#\thttps://bford.info/cachedir/\n'

// A label made safe for a folder name on every system: lower case, letters, digits and dashes.
export function evaniLabel(label: string): string {
  const s = String(label ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '')
  return s || 'out'
}

// The folder for `name` under a project: <project>/.evani/tmp/<name> or <project>/.evani/shots/<name>.
// `sep` lets a caller format for another platform (the Codex brief names Windows paths on any host).
export function evaniFolderPath(projectPath: string, kind: EvaniKind, name: string, sep: '/' | '\\' = '/'): string {
  return [projectPath.replace(/[\\/]+$/, ''), EVANI_DIR, EVANI_SUBDIR[kind], evaniLabel(name)].join(sep)
}

// The words agents are given (orchestrator and worker prompts, both Claude and Codex).
export const EVANI_TMP_PATTERN = '.evani/tmp/<name>'
export const EVANI_SHOTS_PATTERN = '.evani/shots/<name>'

// ---- The old loose folders (recognised, never made) ----

// Exactly the names the app's own agents made at a project's top level.
export const LEGACY_FOLDER = /^\.evani-(tmp|shot)-([A-Za-z0-9][A-Za-z0-9._-]*)$/

export function legacyFolderOf(name: string): { kind: EvaniKind; label: string } | null {
  const m = LEGACY_FOLDER.exec(String(name ?? ''))
  return m ? { kind: m[1] as EvaniKind, label: m[2] } : null
}

// Is this path (from the project folder; / or \) `.evani/shots` or anything inside it? A project's screenshots there
// are never deleted by any automatic clean-up (the owner's rule of 22 Nov 2026, SAFE-05: the Evani.Dev engine's own
// tidy protects them the same way): the screenshot clear-out, the timer, the job-end and sweep clean-ups and the
// owner's "check and remove" press all skip them. Only the owner's own tick and confirm in Disk Clean Up, or a file
// the owner or a helper marks for removal on the file register, removes one.
export const isProjectShotsPath = (rel: string): boolean => /^\.evani\/shots(\/|$)/i.test(String(rel ?? '').replace(/\\/g, '/').replace(/^(\.\/|\/)+/, ''))

// A path inside `.evani/` (relative to the project, parts split on /): which kind it is, how many
// leading parts make up the container folder `.evani/<tmp|shots>/<name>` (what's inside it expires
// item by item), or null for anything else. A file straight under `.evani/<tmp|shots>/` has
// containerLength 2 (it is its own item).
export function evaniPathOf(parts: readonly string[]): { kind: EvaniKind; containerLength: 2 | 3 } | null {
  if (parts.length < 3 || parts[0].toLowerCase() !== EVANI_DIR) return null
  const sub = parts[1].toLowerCase()
  const kind: EvaniKind | null = sub === EVANI_SUBDIR.tmp ? 'tmp' : sub === EVANI_SUBDIR.shot ? 'shot' : null
  if (!kind) return null
  return { kind, containerLength: parts.length === 3 ? 2 : 3 }
}
