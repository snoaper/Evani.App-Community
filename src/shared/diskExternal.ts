// Disk clean-up's "External Project Files": what Evani.App, its helpers, its tests and its builds make OUTSIDE the
// project folders, where each kind is saved, which code makes it, how Evani.App can tell it is its own and how it may
// be removed. The owner (11 Nov 2026): "disc clean up needs to cover everything that Evani has created", and on
// removal: "Same as inside: removed automatically (but it has to be things created by Evani)".
//
// Pure: no fs, no Electron. The guard that every removal outside a project folder goes through is
// src/main/diskExternalCore.ts externalRefusal; the same list in words is in docs/disk-cleanup.md ("External Project
// Files"). Rules: the Evani Bible's SAFE-24, SAFE-25 and SAFE-26.

export const EXTERNAL_LABEL = 'External Project Files'

// The names Evani.App's own code and its helpers give what they make outside a project: `evani-…`, `vibedeck-…`.
// A name alone never makes something removable (SAFE-26): it only says where Evani.App looks, and such a thing
// always waits for the owner's own tick unless the record proves Evani.App made it.
export const OWN_NAME = /^(evani|vibedeck)[-_.]/i
export const isOwnName = (name: string): boolean => OWN_NAME.test(String(name ?? ''))

// How Evani.App knows an outside place is its own.
export type ExternalKnownBy =
  | 'code' // a path its own code builds (the work folder, the data folder)
  | 'git' // git's own list of a project's working copies
  | 'record' // a note in the project's record, written when the thing was made (scripts/fileRecord.mjs)
  | 'name' // its own name on it, in a place its own jobs wrote in (never enough to remove by itself)

export interface ExternalPlace {
  id: string
  label: string // plain name
  where: string // where it is on disk
  owner: string // the code that writes there
  knownBy: ExternalKnownBy
  removal: string // how Disk clean-up treats it
}

// Every place Evani.App writes outside a project folder. A new one joins this list and docs/disk-cleanup.md.
export const EXTERNAL_PLACES: readonly ExternalPlace[] = [
  {
    id: 'work',
    label: 'Evani.App’s work folder',
    where: '%LOCALAPPDATA%\\Evani.App-dev\\<checkout>-<hash>\\<name>\\ (elsewhere ~/.cache/evani-app-dev/): package/ and sandbox-<name>/ test builds, test-tmp/<run>/, wt-<name>/ working copies, copies/<task>/',
    owner: 'scripts/devWork.mjs (devWorkDir), rust-shell/scripts/workDirs.mjs (testBuild, sandboxDir), scripts/test.mjs, src/main/fileDeskCopiesCore.ts',
    knownBy: 'code',
    removal: 'A place of its own in the check: sorted and removed by the rules for work-folder builds, test runs and working copies.'
  },
  {
    id: 'worktrees',
    label: 'Working copies git lists for a project',
    where: 'Wherever a helper added one: the work folder, another drive (E:\\evani-wt\\<name>), a folder next to the project',
    owner: 'Helpers (`git worktree add`), noted by src/main/diskRecordCore.ts; listed by src/main/diskCopiesCore.ts',
    knownBy: 'git',
    removal: 'By the working-copy rule: merged, nothing unsaved, no job needs it; its branch stays.'
  },
  {
    id: 'data',
    label: 'Evani.App’s data folder',
    where: '%APPDATA%\\Evani.App\\ (settings, threads, thread pictures, voice and local models, engines, mail cache, browser profile, update files) and %LOCALAPPDATA%\\VibeDeck\\android\\ (its own Android test devices)',
    owner: 'Evani.App’s features (app.getPath("userData")); src/main/androidPhones.ts',
    knownBy: 'code',
    removal: 'Each feature keeps and trims its own; only the installed engines are listed by a check.'
  },
  {
    id: 'temp',
    label: 'Evani.App’s own-named entries in the system temp folder',
    where: '<system temp>\\evani-<name>-<random>\\ and vibedeck-<name>-<random>\\',
    owner: 'Evani.App’s features (claude.ts, conformanceSmoke.ts, generateImageDesk.ts, githubCore.ts, health.ts, liveUpdate.ts, mail.ts, mailScanCore.ts, qqReviewer.ts, runModelCore.ts, safetyGate.ts, collab/share/repo.ts, liveBannerAiCore.ts), check scripts, and tests from before test runs moved to the work folder',
    knownBy: 'name',
    removal: 'Counted and sized under their own names only; never removed by themselves. Folders Evani.App keeps using under a fixed name (its sessions’ settings, its helpers’ sockets) are never offered.'
  },
  {
    id: 'places',
    label: 'Own-named folders at a drive’s top that a project’s jobs wrote in',
    where: '<drive>:\\evani-<name>\\ (build, temp, render and download folders a helper set: CARGO_TARGET_DIR, TEMP, --out-dir, mkdir, a clone)',
    owner: 'Helpers’ commands; learnt by src/main/diskPlacesCore.ts from the project’s links, build settings and job history',
    knownBy: 'name',
    removal: 'What is inside is sorted like the rest. It goes by itself only when the record proves Evani.App made it and it can be made again; everything else there waits for the owner’s tick.'
  },
  {
    id: 'recorded',
    label: 'Anything else a step made outside the project',
    where: 'The exact folder or file, noted in full in <project>/.evani/files.jsonl',
    owner: 'A helper’s or the orchestrator’s step, noted as it finishes by src/main/diskRecordCore.ts (noteStep) with the job, what it is and whether it can be made again',
    knownBy: 'record',
    removal: 'Removable only when the note proves the step made it (it was not there before the step). A note of a file a step only wrote in is listed, never removed.'
  }
]

// Why an outside path may not be removed, in the words every check and delete uses.
export const EXT_WHY = {
  notFull: 'Not a full path',
  odd: 'Written as a network, device or unusual path, which Evani.App never uses for what it makes',
  climbs: 'Its path climbs out with “..”',
  unread: 'Can’t be read',
  link: 'Reached through a link or another name for its folder (never followed)',
  top: 'A drive’s top',
  yours: 'In your own folders: Evani.App never removes anything there',
  system: 'A system folder or another program’s data: Evani.App never removes anything there',
  ownCheck: 'It is, holds or sits in a project folder or one of Evani.App’s own folders, which has its own check',
  notOwned: 'Not in one of Evani.App’s own folders and not on its record as something it made: only listed',
  side: 'A folder next to the project that git does not list as one of its working copies: nothing shows Evani.App made it, so it is only listed'
} as const

// Why something Evani.App may remove outside its own folders still waits for the owner's own tick, in the words every
// check uses. Only what the record proves a step made, all of it inside the time its note covers, and that the same
// command makes again, ever goes by itself.
export const EXT_TICK = {
  noProof: 'Nothing on record proves Evani.App made it, so it never goes by itself: tick it yourself to remove it',
  changed: 'It was changed outside the time Evani.App’s note of it covers, so the note can’t vouch for all of it: tick it yourself to remove it',
  result: 'A folder, render, download or copy that nothing makes again by itself never goes by itself: tick it yourself to remove it',
  git: 'It holds a git project, which may hold work saved nowhere else: tick it yourself to remove it',
  temp: 'Left in the system temp folder under Evani.App’s own names. They never go by themselves: tick them yourself to remove them'
} as const

// The system temp folder's own-named leftovers are two rows of the work folder's check, never one row per entry
// (there can be tens of thousands): what may be ticked, and what stays.
export const TEMP_ROW_ID = 'temp:leftovers'
export const TEMP_KEPT_ROW_ID = 'temp:kept'
// Folders Evani.App keeps using under a fixed name (its sessions' settings, its helpers' sockets, collaboration,
// research notes, worker reports): live state, never offered.
export const LIVE_TEMP = /^(evani-claude-settings|evani-hh-|evani-collab-|evani-worker-reports|vibedeck-research)/i
// A name ending the way a per-run temp folder does: `-` and six letters and digits with a digit or both cases among
// them (fs.mkdtemp), so a plain word such as `evani-helper-socket` is never taken for one.
const RUN_END = /[-_.]([A-Za-z0-9]{6})$/
export function isRunTempName(name: string): boolean {
  const n = String(name ?? '')
  if (!isOwnName(n) || LIVE_TEMP.test(n)) return false
  const m = RUN_END.exec(n)
  return !!m && (/\d/.test(m[1]) || (/[a-z]/.test(m[1]) && /[A-Z]/.test(m[1])))
}
