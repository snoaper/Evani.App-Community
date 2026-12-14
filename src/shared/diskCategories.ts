// Disk clean-up's categories: every kind of file Evani.App, its helpers, its tests and the Evani.Dev build pipeline
// write, each with who makes it, what it is for, where it is saved, what keeps it needed and when it may go.
// The decision is by category and real need (a job still going, work not yet in the main version, the newest
// release, a picture inside its window), never by age alone: age counts only where a category's rule says so, and
// the rules that existed before this list are kept as they were (src/shared/diskRetention.ts, diskVersions.ts).
//
// A scan sorts what it finds into three groups (verdictOf):
//   - disposable: its category is known and its rule says it is no longer needed;
//   - needed: its category is known and something still needs it (the item says what);
//   - unknown: no record says what made it and it is not in one of Evani.App's own marked places. It is only ever
//     flagged for the owner to review, never removed by itself.
// "Known" comes from the record written when the thing was made (scripts/fileRecord.mjs: `<project>/.evani/
// files.jsonl`), from one of Evani.App's own marked places (`.evani/tmp`, `.evani/shots`, a tagged folder, its work
// folder), or from git's own list of the project's working copies.
//
// Pure: no fs, no Electron. The inventory in docs/disk-cleanup.md is this list in words (tests/diskCategories.test.mjs
// keeps the two in step). The owner's brief: "Disk clean-up rules and file tracking", 11 Nov 2026.

import type { DiskSource, RetentionClass } from './diskRetention'

// The clean-up kind a category is listed under.
export type CategoryClass = RetentionClass

// 'review': "Needs your OK" (the owner, 8 Dec 2026): Evani.App made it, but it can't prove which job made it, or that
// the job is settled. Since 9 Dec 2026 there are no ticks: SAFE-52 decides it Keep or Remove (shared/diskDecide.ts).
export type DiskVerdict = 'disposable' | 'review' | 'needed' | 'unknown'

// The firm verdict every listed item gets (shared/diskVerdict.ts; the owner's brief "Job artefact lifecycle and
// clean-up verdicts", 13 Nov 2026: "It either breaks or it doesn't break"):
//   safe      Evani.App made it, its kind's rule has run out, nothing holds it, and the very look the remover makes
//             right before it deletes would let it go (diskFirmCore.ts pressGate: one rulebook for the check and the
//             delete, brief "Disk clean-up totals and list", 8 Dec 2026);
//   review    "Needs your OK": Evani.App made it, but nothing proves which job made it or that the job is settled (a
//             job on hold was working when it was made, its job left the list of threads or can't be found). Never
//             Safe to delete by itself; since 9 Dec 2026 SAFE-52 decides it Keep or Remove on top (shared/diskDecide.ts:
//             by its 30-day rule, Keep while a job on hold may have made it);
//   keep      Evani.App made it and something holds it: the hold says what, and when it ends (a date or a condition);
//   not-ours  nothing proves Evani.App made it: listed with its size, left alone, never removable here.
export type Firm = 'safe' | 'review' | 'keep' | 'not-ours'

// What keeps an item, and when the keep ends: on a date (`until`, ms), or when something happens (`when`: plain words
// that read after "until": "its job is finished"). Neither: kept for good.
export interface Hold {
  why: string
  until?: number
  when?: string
}

// The group card a firm verdict is counted in (the three cards kept their ids when their words changed).
export const FIRM_GROUP: Record<Firm, DiskVerdict> = { safe: 'disposable', review: 'review', keep: 'needed', 'not-ours': 'unknown' }

// How Evani.App knows what an item is: a line in the project's record; one of its own marked places; git's list of
// the project's working copies; a job's own saved list of the files it wrote (`jobs`: the catch-up for what was made
// before the record existed; it links an item to its jobs, so it stays while one of them is unsettled, and it never
// lets anything go by itself: diskRetention.ts autoRemovable and ownerCheckRemovable leave it out); or nothing (found
// by its name only).
export type DiskOrigin = 'record' | 'place' | 'git' | 'jobs' | 'none'

// The keep-or-remove rule, by name (the plain words are each category's `keep` and `remove`):
//   age      the category's own lifetime since its last change (the lifetimes that existed before: lifetimeMs)
//   run      a test run's own folder: goes when the run ends (a killed run's, a day later)
//   newest   the live one and the newest few stay; older ones go
//   lineage  the newest two of each lineage stay; older versions go
//   merged   a working copy goes once all its work is in the main version and nothing in it is unsaved
//   own      its own sweeper decides (one place in the code); Disk clean-up never lists it
//   review   never removed by Evani.App: listed for the owner
//   never    never removed
export type DiskRule = 'age' | 'run' | 'newest' | 'lineage' | 'merged' | 'own' | 'review' | 'never'

export type FileCategoryId =
  | 'screenshot'
  | 'progress-shot'
  | 'scratch'
  | 'job-notes'
  | 'test-scratch'
  | 'cache'
  | 'build'
  | 'release'
  | 'sourcemaps'
  | 'archive'
  | 'build-cache'
  | 'worktree'
  | 'dev-work'
  | 'engine'
  | 'kept'
  | 'generated'
  | 'kept-picture'
  | 'app-scratch'
  | 'app-record'
  | 'app-cache'
  | 'self-build'
  | 'project'
  | 'leftover'
  | 'external-temp'
  | 'external-result'
  | 'outside'

export interface FileCategory {
  id: FileCategoryId
  label: string // plain name
  owner: string // who makes it
  purpose: string // what it is for
  where: string // where it is saved
  cls: CategoryClass | null // the clean-up kind it is listed under (null: never listed by a scan)
  rule: DiskRule
  keep: string // what makes it still needed
  remove: string // when it becomes disposable
  auto: boolean // with "Remove what can go by itself" on, a recorded item of this category goes without a click
}

export const FILE_CATEGORIES: readonly FileCategory[] = [
  {
    id: 'screenshot',
    label: 'Screenshots and recordings',
    owner: 'Helpers and check scripts',
    purpose: 'Pictures and clips made while checking work',
    where: '<project>/.evani/shots/<name>/ (older: .evani-shot-<name>/, .vibedeck/screenshots/, .vibedeck/qqloop/<builder>/round-<n>/)',
    cls: 'shot',
    rule: 'age',
    keep: 'The job that made it is unfinished, on hold, or its review is open or not committed yet; it is the desktop background; or it is newer than the screenshot days in Settings (1 by default).',
    remove: 'Older than that, once its job is settled (committed, resolved or archived by you): Remove, and it goes when you press Clean up now. A project’s .evani/shots is never cleared by itself: not by the timer, not by the weekly run.',
    auto: false
  },
  {
    id: 'progress-shot',
    label: 'Progress screenshots',
    owner: 'Helpers (progress-shot.mjs)',
    purpose: 'Milestone pictures shown in the Viewer',
    where: '<project>/.evani/shots/progress/<task>/',
    cls: 'shot',
    rule: 'age',
    keep: 'Until five days after the task’s newest picture (longer when the screenshot days are longer), and while its job is unfinished, on hold, or its review is open or not committed yet.',
    remove: 'After that, once its job is settled (committed, resolved or archived by you): Remove, and it goes when you press Clean up now. Never cleared by itself, not by the weekly run either.',
    auto: false
  },
  {
    id: 'scratch',
    label: 'Test copies, temp files and logs',
    owner: 'Helpers, check scripts and Evani.App',
    purpose: 'Temporary copies, profiles, probe kits, logs and old Monitor reports',
    where: '<project>/.evani/tmp/<name>/ (older: .evani-tmp-<name>/; Monitor reports in .vibedeck/monitor/<packet>/)',
    cls: 'tmp',
    rule: 'age',
    keep: 'The job that made it is unfinished, paused, on hold or was stopped; such a job works in it; a running program uses it; or it changed in the last week (a copy over 250 MB: the last day). The newest Monitor report always stays.',
    remove: 'Untouched for longer than that, once its job is settled (committed, resolved or archived by you). When Evani.App can’t place the job that made it, or that job’s thread left the list of threads before it was settled, it goes after 30 days with no change and no program using it (SAFE-52); but if an unfinished or held job was at work when it was made, it stays Keep until that job is finished (SAFE-26).',
    auto: true
  },
  {
    id: 'job-notes',
    label: 'Job notes, logs and results',
    owner: 'Helpers and the orchestrator',
    purpose: 'What a job writes for later work to read: design notes, hand-overs, logs, results files, patches, ready-to-run steps',
    where: '<project>/.evani/tmp/<name>/ (anything small there that is not a picture, video, sound, archive, program, cache or clone)',
    cls: 'tmp',
    rule: 'review',
    keep: 'The job that wrote it, or any job on the same topic or request, is unfinished, paused, on hold or was stopped; or it changed in the last 30 days.',
    remove: 'Once no job on its topic or request is open, 30 days after its last change: by your Clean up now press and the weekly run (SAFE-26, SAFE-52).',
    auto: false
  },
  {
    id: 'test-scratch',
    label: 'Test runs’ own folders',
    owner: 'Evani.App’s tests (scripts/test.mjs, scripts/testScratch.mjs)',
    purpose: 'Fixtures and temp files of one test run',
    where: '<work folder>/test-tmp/<run>/ and <project>/.evani/tmp/<label>-<pid>/ (told by the file the run leaves in it, .evani-test-run; never by its name)',
    cls: 'tmp',
    rule: 'run',
    keep: 'Its test run is still going.',
    remove: 'The run removes it when it ends; a killed run’s folder goes once nobody has touched it for a day.',
    auto: true
  },
  {
    id: 'cache',
    label: 'Caches',
    owner: 'Build tools, linters and test runners',
    purpose: 'Files a tool rebuilds by itself when needed',
    where: 'Known cache folders git ignores (.cache, .vite, .turbo, coverage, __pycache__ …)',
    cls: 'cache',
    rule: 'age',
    keep: 'Used in the last week.',
    remove: 'Not used for a week: its tool makes it again.',
    auto: false
  },
  {
    id: 'build',
    label: 'Old builds',
    owner: 'Helpers and build scripts',
    purpose: 'Installers and build copies kept by version',
    where: '<project>/.evani-build-<label>/<version>/',
    cls: 'build',
    rule: 'newest',
    keep: 'The live build (marked .evani-live, else the newest) and the newest builds besides it (2 by default, in Settings).',
    remove: 'Older than those. When nothing marks which build is live, older ones go after 30 days with no change and no program using them (SAFE-52).',
    auto: true
  },
  {
    id: 'release',
    label: 'Release builds',
    owner: 'The release build (scripts/release-build.mjs, rust-shell/scripts/package.mjs --release)',
    purpose: 'Installers and their folders, one per released version',
    where: '<project>/release/<version>/, dist/, installers/',
    cls: 'build',
    rule: 'newest',
    keep: 'The newest release and the two before it.',
    remove: 'Older ones are Remove and go when you press Clean up now; they never go by themselves, not by the weekly run either.',
    auto: false
  },
  {
    id: 'sourcemaps',
    label: 'Release source maps',
    owner: 'The release build',
    purpose: 'What turns a crash report of a released version back into readable code',
    where: '<project>/sourcemaps/<version>-<build>/',
    cls: 'build',
    rule: 'newest',
    keep: 'The newest release’s and the two before it: those versions can still send crash reports.',
    remove: 'Older ones are Remove and go when you press Clean up now; they never go by themselves, not by the weekly run either.',
    auto: false
  },
  {
    id: 'archive',
    label: 'Older versions',
    owner: 'Helpers and their build steps',
    purpose: 'Earlier versions of the same model, export or copy (horse-v2.glb, dist-v3, out-2026-10-30)',
    where: 'Versioned names git ignores in the project folder, its working copies and Evani.App’s work folder',
    cls: 'archive',
    rule: 'lineage',
    keep: 'The newest two of each (by version number and by last change), anything changed in the last day, anything a running program uses.',
    remove: 'Older versions are Remove and go when you press Clean up now. They never go by themselves, not by the weekly run and whatever Archived Versions is set to: an older model, export or save can be something the project still uses.',
    auto: false
  },
  {
    id: 'build-cache',
    label: 'Build caches',
    owner: 'Build tools (Cargo’s target folder and anything else marked CACHEDIR.TAG)',
    purpose: 'Compiled output that is made again by the next build',
    where: 'A project’s working copies and Evani.App’s work folder (never the project folder’s own build)',
    cls: 'archive',
    rule: 'newest',
    keep: 'The two newest builds of the project, anything changed in the last day, anything a running program uses. A finished working copy’s build goes with the copy.',
    remove: 'Older builds: Manual review (default) lists them, Automatic removes them.',
    auto: false
  },
  {
    id: 'worktree',
    label: 'Working copies',
    owner: 'Helpers (git worktree add) and Evani.App (a task’s own copy)',
    purpose: 'A task’s own copy of the project, on its own branch',
    where: '<work folder>/wt-<name>/, <work folder>/copies/<task>/, or wherever git lists one for the project',
    cls: 'copy',
    rule: 'merged',
    keep: 'It holds work that is not in the main version (commits not merged, changes not committed, new files, a merge in progress); a job that is unfinished, paused, on hold or was stopped made it or works in it; a running program uses it; it is locked; it holds results you asked for; or it changed in the last day.',
    remove: 'All its work is in the main version, nothing in it is unsaved, no job needs it and it has been idle for a day: the folder goes, its branch stays. One that holds job notes or pictures in its own .evani folder, or files git ignores that can’t be made again (an export, a package, a save), or whose job Evani.App can’t place or whose thread left the list of threads before it was settled, waits for your tick.',
    auto: true
  },
  {
    id: 'dev-work',
    label: 'Work-folder builds and test copies',
    owner: 'Check scripts, test builds (package.mjs) and Windows Sandbox tests',
    purpose: 'Big copies of the project, test builds and sandbox folders kept outside the project so searches stay fast',
    where: '<work folder>/<name>/ (%LOCALAPPDATA%\\Evani.App-dev\\<checkout>-<hash>\\, ~/.cache/evani-app-dev/ elsewhere)',
    cls: 'tmp',
    rule: 'age',
    keep: 'The job that made it is unfinished, paused, on hold or was stopped; a running program uses it; or it changed in the last week (over 250 MB: the last day).',
    remove: 'Untouched for longer than that, once its job is settled. For one whose job Evani.App can’t place, or whose thread left the list of threads before it was settled, it goes after 30 days with no change and no program using it (SAFE-52); but if an unfinished or held job was at work when it was made, it stays Keep until that job is finished (SAFE-26).',
    auto: true
  },
  {
    id: 'engine',
    label: 'Evani.dev engines',
    owner: 'Evani.App (the engines installed with it)',
    purpose: 'The Evani.dev engine packs games run on',
    where: '<data folder>/evani-dev/engines/<pack>/',
    cls: 'build',
    rule: 'newest',
    keep: 'The engine in use now, the newest besides it, and any engine a game still uses.',
    remove: 'Older engines no game uses are Remove and go when you press Clean up now; never by the weekly run.',
    auto: false
  },
  {
    id: 'kept',
    label: 'Kept for good',
    owner: 'Helpers or you',
    purpose: 'Reference files marked to keep',
    where: '<project>/.evani-keep-<label>/',
    cls: 'keep',
    rule: 'never',
    keep: 'Always.',
    remove: 'Never.',
    auto: false
  },
  {
    id: 'generated',
    label: 'Pictures and media you asked for',
    owner: 'Evani.App’s picture, video and media tools; custom tabs',
    purpose: 'Results you asked for: generated pictures, saved media, a tab’s own files, reference pictures',
    where: '<project>/generated-images/, .evani/tabs/<tab>/, .evani/commons/, .evani/refs/',
    cls: null,
    rule: 'never',
    keep: 'Always: they are your results.',
    remove: 'Never by Evani.App.',
    auto: false
  },
  {
    id: 'kept-picture',
    label: 'Pictures kept for threads',
    owner: 'Evani.App',
    purpose: 'Its own copy of every picture a helper’s thread names, so previews always open',
    where: '<data folder>/thread-pictures/<project>/<thread>/',
    cls: null,
    rule: 'own',
    keep: 'While its job runs; 24 hours after the job is committed or the picture was last shown; 7 days for a job never committed.',
    remove: 'After that, by its own sweep (keptCopyExpired in src/main/keptPicturesCore.ts).',
    auto: false
  },
  {
    id: 'app-scratch',
    label: 'Evani.App’s own temp files',
    owner: 'Evani.App’s features (picture requests, mail, model runs, smoke checks)',
    purpose: 'Short-lived working files of one action',
    where: '<data folder>/tmp/<name>-<random>/',
    cls: null,
    rule: 'own',
    keep: 'The action that made it removes it when it ends; anything left stays while a running program uses it or it changed in the last day.',
    remove: 'Untouched for a day, by its own sweep (src/main/appScratchCore.ts).',
    auto: false
  },
  {
    id: 'app-record',
    label: 'Evani.App’s settings and records',
    owner: 'Evani.App',
    purpose: 'Settings, threads, chats, sign-ins, keys, logs and each project’s own records',
    where: '<data folder>/ (settings.json, state.json, registry.sqlite, activity/, claude/, logs/ …) and <project>/.vibedeck/, <project>/.evani/files.jsonl',
    cls: null,
    rule: 'never',
    keep: 'Always.',
    remove: 'Never by Disk clean-up.',
    auto: false
  },
  {
    id: 'app-cache',
    label: 'Evani.App’s downloads and caches',
    owner: 'Evani.App',
    purpose: 'Voice and local models, the mail picture cache, the browser’s profile, update files',
    where: '<data folder>/voice-models/, mail-image-cache/, artifact-vendor/, browser-host/, update/',
    cls: null,
    rule: 'own',
    keep: 'While the feature that uses it is on.',
    remove: 'Each feature trims or replaces its own; Disk clean-up never lists them.',
    auto: false
  },
  {
    id: 'self-build',
    label: 'Restart & update’s own build',
    owner: 'Restart & update and the tool folders it uses',
    purpose: 'What the next update is built from and with',
    where: '<project>/rust-shell/.tmp-self, .tmp-node, .tmp-tools, .tmp-cargo, .tmp-release',
    cls: null,
    rule: 'never',
    keep: 'Always: the next update reuses it.',
    remove: 'Never by Disk clean-up.',
    auto: false
  },
  {
    id: 'project',
    label: 'Project files',
    owner: 'You and the helpers working for you',
    purpose: 'The project itself: everything git tracks, its packages and its own live build',
    where: '<project>/ (src, docs, node_modules, out, dist, target …)',
    cls: null,
    rule: 'never',
    keep: 'Always.',
    remove: 'Never by Disk clean-up.',
    auto: false
  },
  {
    id: 'leftover',
    label: 'Leftovers of unknown origin',
    owner: 'Unknown: made before Evani.App kept a record, or by a tool that left none',
    purpose: 'Unknown; found only by a name that looks like temp files, logs, screenshots or installers',
    where: 'Anything git ignores in the project folder with such a name (.tmp-*, *.log, loose screenshots)',
    cls: 'tmp',
    rule: 'review',
    keep: 'Until you decide.',
    remove: 'Never by Evani.App: where it came from is unknown, so it is Keep and only listed, with its size (SAFE-52).',
    auto: false
  },
  // External Project Files (shared/diskExternal.ts): what was made for a project outside its folder, its working
  // copies and Evani.App's own work and data folders. Three categories, by what the record can show.
  {
    id: 'external-temp',
    label: 'External temp and build folders',
    owner: 'A helper’s step that set a build or temp folder outside the project (CARGO_TARGET_DIR, --target-dir, TEMP)',
    purpose: 'Build output and temp files that the same command makes again',
    where: 'The exact folder, noted in full in the record with proof that the step made it (it was not there before the step)',
    cls: 'external',
    rule: 'age',
    keep: 'The job that made it is unfinished, paused, on hold or was stopped; such a job works in it; a running program uses it; it holds a git project; or it changed in the last week (over 250 MB: the last day).',
    remove: 'Untouched for longer than that, once its job is settled. When the note can’t vouch for all of it, nothing proves Evani.App made it, so it is Keep and only listed; when its job can’t be placed, it goes after 30 days with no change and no program using it (SAFE-52); but if an unfinished or held job was at work when it was made, it stays Keep until that job is finished (SAFE-26).',
    // By itself only with proof on record that a step made it (diskExternalCore.ts decideExternal); the timer and
    // the owner's press each have a fixture test (tests/diskExternalFiles.test.mjs), as SAFE-26 asks.
    auto: true
  },
  {
    id: 'external-result',
    label: 'External renders, downloads and copies',
    owner: 'A helper’s step that made a folder, a clone, a render, an export or a download outside the project',
    purpose: 'Results and copies that nothing can make again by itself',
    where: 'The exact folder or file, noted in full in the record with proof that the step made it',
    cls: 'external',
    rule: 'review',
    keep: 'The job that made it is unfinished, paused, on hold or was stopped; such a job works in it; a running program uses it; or it changed in the last week.',
    remove: 'Never by Evani.App: a render, download or copy may not be made again, so it is Keep (SAFE-52); it stays until you remove it yourself.',
    auto: false
  },
  {
    id: 'outside',
    label: 'External Project Files',
    owner: 'A helper or tool that wrote outside the project with no proof on record of what it made (before the record kept that proof, or a step nobody noted)',
    purpose: 'Unknown; listed so nothing Evani.App wrote elsewhere is forgotten',
    where: 'In an own-named folder at a drive’s top that the project’s jobs wrote in (evani-…), among Evani.App’s own-named entries in the system temp folder, or a folder next to the project',
    cls: 'external',
    rule: 'review',
    keep: 'Until you decide; and while a job that wrote there is unfinished, paused, on hold or was stopped.',
    remove: 'Never by Evani.App: nothing on record proves Evani.App made it, so it is Keep and only listed, with its size (SAFE-52).',
    auto: false
  }
]

const BY_ID = new Map(FILE_CATEGORIES.map((c) => [c.id, c]))
export const isCategoryId = (id: unknown): id is FileCategoryId => typeof id === 'string' && BY_ID.has(id as FileCategoryId)
export const categoryInfo = (id: FileCategoryId): FileCategory => BY_ID.get(id)!

// ---- The fixed rule per kind of file (docs/artefact-lifecycle.md is this table in words) ----
//
// One rule per kind, in the manner of Gradle's cache clean-up (a fixed "unused for N days" per kind of file, age
// counted from last use, never while in use, shorter for what can be made again here: ideas only, from
// https://docs.gradle.org/current/userguide/directory_layout.html). The owner's pick of 13 Nov 2026.
//   job-end   thrown away when the job that made it is finished
//   hold      kept for a set time after its last use, then it goes
//   status    a working copy: by what it holds (shared/copyStatus.ts)
//   newest    the newest few stay, older ones go
//   shared    kept once for every job and bounded: never touched when a job ends
//   own       the feature that made it clears it itself; Disk clean-up never lists it
//   never     never removed by Evani.App
//   not-ours  nothing proves Evani.App made it: left alone
export type Life = 'job-end' | 'hold' | 'status' | 'newest' | 'shared' | 'own' | 'never' | 'not-ours'

export const LIFE_WORDS: Record<Life, string> = {
  'job-end': 'Goes when its job is finished',
  hold: 'Kept for a set time, then goes',
  status: 'By what it holds',
  newest: 'The newest stay, older ones go',
  shared: 'Shared and bounded',
  own: 'Its own feature clears it',
  never: 'Never removed',
  'not-ours': 'Not Evani’s, left alone'
}

// `rebuild`: can it be made again, and by what. `rule`: what happens to it and when, in plain words.
export const CATEGORY_LIFE: Record<FileCategoryId, { life: Life; rebuild: string; rule: string }> = {
  screenshot: { life: 'hold', rebuild: 'Yes: the check that took it can take it again', rule: 'In a project’s .evani/shots: never removed by itself; listed once older than the screenshot days in Settings (1 by default), and removed only by your own Clean up now press (never by itself or the weekly run: SAFE-05, SAFE-52). In the older places (.vibedeck/screenshots, a loose .evani-shot folder): kept for a day and while its job is open; then it goes.' },
  'progress-shot': { life: 'hold', rebuild: 'Only by doing the work again', rule: 'Never removed by itself (it is in .evani/shots): listed once five days have passed since the task’s newest picture, and removed only by your own Clean up now press (never by the weekly run: SAFE-52).' },
  scratch: { life: 'job-end', rebuild: 'Yes: the job’s own steps make it again', rule: 'Goes when the job that made it is finished and nothing has touched it for an hour. With no job on its record: once it has not been used for 3 days (a copy over 250 MB: a day). The newest Monitor report always stays; older ones go after 3 days.' },
  'job-notes': { life: 'hold', rebuild: 'No: the job wrote it once', rule: 'Kept while any job on its topic is open, and for 30 days after its last change; then it goes.' },
  'test-scratch': { life: 'job-end', rebuild: 'Yes: the next test run makes it again', rule: 'The test run removes it when it ends; a killed run’s folder goes once nobody has touched it for a day.' },
  cache: { life: 'not-ours', rebuild: 'Yes: its tool rebuilds it', rule: 'A tool’s own cache in the project folder, known by its name only: left alone. One on Evani.App’s record goes once it has not been used for a week.' },
  build: { life: 'newest', rebuild: 'Yes: the build that made it makes it again', rule: 'The live build and the newest two besides it stay; older ones go. While no build is marked live, all of them stay.' },
  release: { life: 'newest', rebuild: 'Yes, from its release tag, but slowly', rule: 'The newest release and the two before it stay. Older ones go only when Evani.App’s record shows it made them; known by name only, they are left alone.' },
  sourcemaps: { life: 'newest', rebuild: 'Yes, from its release tag, but slowly', rule: 'The newest release’s and the two before it stay. Older ones go only when Evani.App’s record shows it made them; known by name only, they are left alone.' },
  archive: { life: 'not-ours', rebuild: 'Not known: it may be a source file', rule: 'An older version known only by its name (horse-v1.glb): left alone. A name is not proof that nothing needs it.' },
  'build-cache': { life: 'shared', rebuild: 'Yes: the next build makes it again (that build is slower once)', rule: 'Kept once and shared by every job; never touched when a job ends. The two newest builds of a project always stay; an older one goes once it has not changed for a day and nothing uses it. A finished working copy’s build goes with the copy.' },
  worktree: { life: 'status', rebuild: 'Yes: git makes the same copy again from its branch, which stays', rule: 'By its status. All its work in the main version, nothing unsaved, its job finished and idle for a day: the folder goes, its branch stays. Unsaved changes, work not in the main version, stashed work, a merge in progress, in use, locked, or files that can’t be made again: kept, never removed by itself.' },
  'dev-work': { life: 'job-end', rebuild: 'Yes: the check or build that made it makes it again', rule: 'Goes when the job that made it is finished and nothing has touched it for an hour. With no job on its record: once it has not been used for a week (over 250 MB: a day).' },
  engine: { life: 'newest', rebuild: 'Yes: Evani.App downloads it again', rule: 'The engine in use, the newest besides it and any engine a game uses stay. Older ones are safe to delete; they go on your press, never on the timer.' },
  kept: { life: 'never', rebuild: 'No', rule: 'Kept for good.' },
  generated: { life: 'never', rebuild: 'No: they are your results', rule: 'Kept for good: only you remove them.' },
  'kept-picture': { life: 'own', rebuild: 'No', rule: 'Kept while its job runs; 24 hours after the job is committed; 7 days for a job never committed. Its own sweep removes it.' },
  'app-scratch': { life: 'own', rebuild: 'Yes', rule: 'The action that made it removes it when it ends; anything left goes after a day untouched, by its own sweep.' },
  'app-record': { life: 'never', rebuild: 'No', rule: 'Kept for good.' },
  'app-cache': { life: 'own', rebuild: 'Yes: downloaded again', rule: 'Kept once and shared; each feature trims or replaces its own.' },
  'self-build': { life: 'never', rebuild: 'Yes, but the next update needs it', rule: 'Kept for good: the next update is built from it.' },
  project: { life: 'never', rebuild: 'No', rule: 'Kept for good: it is the project.' },
  leftover: { life: 'not-ours', rebuild: 'Not known', rule: 'Known only by a name that looks like temp files, logs or screenshots: left alone.' },
  'external-temp': { life: 'job-end', rebuild: 'Yes: the same command makes it again', rule: 'When the record proves a step made it: goes once its job is finished and it has not been used for a week (over 250 MB: a day). Outside Evani.App’s own folders, removing by itself has a second switch of its own.' },
  'external-result': { life: 'never', rebuild: 'No', rule: 'Kept: a render, download, export or copy that nothing makes again. Only you remove it.' },
  outside: { life: 'not-ours', rebuild: 'Not known', rule: 'Outside Evani.App’s own folders with no proof on record that it made it: left alone.' }
}
export const lifeOf = (id: FileCategoryId | undefined): Life | null => (id ? CATEGORY_LIFE[id].life : null)

// ---- What a scan's item is, when no record names it ----

export interface Sortable {
  id: string // its path from the project folder (or its full path when outside it)
  cls: RetentionClass
  source: DiskSource
  lineage?: string
}

const PROGRESS = /^\.evani\/shots\/progress(\/|$)/i
const RELEASE_TOP = /(^|\/)(release|releases|dist|installers)\//i
const SOURCEMAPS_TOP = /(^|\/)sourcemaps\//i

// The category an item falls in by where it is, and how sure that is: one of Evani.App's own marked places
// ('place'), git's list of working copies ('git'), or a guess from its name alone ('none').
export function placeCategory(i: Sortable, o: { engines?: boolean } = {}): { category: FileCategoryId; origin: DiskOrigin } {
  const rel = i.id.replace(/\\/g, '/')
  // Outside Evani.App's folders nothing is known by its place: only the record (with proof that a step made it) says
  // more (src/main/diskExternalCore.ts gives the category the record names).
  if (i.source === 'external') return { category: 'outside', origin: 'none' }
  if (i.source === 'copy') return { category: 'worktree', origin: 'git' }
  // (In the work folder a test run's folder is told by its place, test-tmp/, never by a name that ends in digits.)
  if (i.source === 'work') return { category: /(^|\/)test-tmp(\/|$)/.test(rel) ? 'test-scratch' : 'dev-work', origin: 'place' }
  if (i.source === 'version') {
    // A build marks itself as a rebuildable cache (CACHEDIR.TAG); a versioned name is only a name.
    return i.lineage?.startsWith('builds|') ? { category: 'build-cache', origin: 'place' } : { category: 'archive', origin: 'none' }
  }
  if (i.source === 'legacy') {
    if (i.cls === 'cache') return { category: 'cache', origin: 'none' }
    if (i.cls === 'build') return { category: SOURCEMAPS_TOP.test(rel) ? 'sourcemaps' : RELEASE_TOP.test(rel) ? 'release' : 'leftover', origin: 'none' }
    return { category: 'leftover', origin: 'none' }
  }
  // tagged, app: Evani.App's own marked places.
  if (i.cls === 'shot') return { category: PROGRESS.test(rel) ? 'progress-shot' : 'screenshot', origin: 'place' }
  if (i.cls === 'build') return { category: o.engines ? 'engine' : 'build', origin: 'place' }
  if (i.cls === 'keep') return { category: o.engines ? 'engine' : 'kept', origin: 'place' }
  // (A test run's own folder is told by the file it leaves there, and a job's notes by what they are: the scan sets
  // those two itself, diskScanCore.ts finishProject. Never by a name: a job's `commons-503` looks like `<label>-<pid>`.)
  return { category: 'scratch', origin: 'place' }
}

// ---- The three groups ----

export interface Sorted {
  verdict?: DiskVerdict
  origin?: DiskOrigin
  category?: FileCategoryId
  firm?: Firm
}

// The card an item is counted in: by its firm verdict; a check kept from before there was one, by its old group.
export const groupOfItem = (i: Sorted): DiskVerdict => (i.firm ? FIRM_GROUP[i.firm] : (i.verdict ?? 'unknown'))

// The group an item belongs to: unknown when nothing says what made it; else disposable when its rule lets it go
// now (`reclaimable`: expired, nothing protects it, measured), needed otherwise.
export function verdictOf(origin: DiskOrigin, reclaimable: boolean): DiskVerdict {
  if (origin === 'none') return 'unknown'
  return reclaimable ? 'disposable' : 'needed'
}

// `short`: a few words for under a group's size in the tab. The words are the two verdicts (the owner, 9 Dec 2026:
// "these things are keep, these things are delete"): Remove and Keep, and what Evani.App did not make (always kept).
// 'review' keeps its id for checks saved before the two verdicts; the screen never shows it as a group of its own (it
// is counted with Keep until the next check decides it: DiskParts.tsx shownGroups).
export const VERDICTS: readonly { id: DiskVerdict; label: string; hint: string; short: string }[] = [
  { id: 'disposable', label: 'Remove', hint: 'Evani.App made these and its rules say they can go: Clean up now removes them, with no questions.', short: 'Clean up now removes them' },
  { id: 'review', label: 'Keep for now', hint: 'From a check before Keep and Remove: kept until the next check decides them.', short: 'decided at the next check' },
  { id: 'needed', label: 'Keep', hint: 'Evani.App made these and something still needs them; each says what, and when that ends.', short: 'each says why and until when' },
  { id: 'unknown', label: 'Not made by Evani.App (kept)', hint: 'Nothing shows Evani.App made these, so they are never removed: listed with their size only.', short: 'never removed' }
]

export interface GroupTotal {
  bytes: number
  count: number
}

export type DiskGroups = Record<DiskVerdict, GroupTotal>

// A group's figures, also from a check saved before there was a "Needs your OK" group (it then has none).
export const groupOf = (g: Partial<DiskGroups> | null | undefined, id: DiskVerdict): GroupTotal => g?.[id] ?? { bytes: 0, count: 0 }

export function groupTotals(items: readonly (Sorted & { bytes: number })[]): DiskGroups {
  const out: DiskGroups = { disposable: { bytes: 0, count: 0 }, review: { bytes: 0, count: 0 }, needed: { bytes: 0, count: 0 }, unknown: { bytes: 0, count: 0 } }
  for (const i of items) {
    const g = out[groupOfItem(i)]
    g.bytes += i.bytes
    g.count++
  }
  return out
}

// Words for an item's origin, shown beside it.
export function originText(i: Sorted & { creator?: string }): string {
  if (i.origin === 'record') return i.creator ? `Made by ${i.creator}` : 'On record'
  if (i.origin === 'git') return 'A working copy git lists for this project'
  if (i.origin === 'place') return 'In one of Evani.App’s own folders (made before it kept a record)'
  if (i.origin === 'jobs') return 'Linked to a job that wrote in it'
  return 'Nothing proves Evani.App made it'
}
