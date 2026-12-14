// Launch Pad: the owner's private custom tab (docs/launch-pad.md). One card per Evani product
// publishing area; pressing its button sends that area's fixed brief to the project's orchestrator
// as a saved request (as a Next step's Send does), and the card follows the helper it starts.
//
// The tab reaches this only through the custom-tab bridge (tool `launch_pad`), after the manifest,
// Allow-card, integrity, hidden-tab and rate checks, and then only in the visible tab `launch-pad`,
// on the owner PC, in the Evani.App source project (src/main/launchPadCore.ts launchPadOwnerAllowed).
// The tab never chooses the words that are sent: only an area id from LAUNCH_PAD_AREAS.
// Pure: no Electron, no Node. tests/launchPad.test.mjs.

import { EVANI_SITE_TARGETS } from './evaniSite'

export const LAUNCH_PAD_TOOL = 'launch_pad'
export const LAUNCH_PAD_TAB = 'launch-pad'

// Owner-only custom tabs: never shared to the gallery (tabGalleryShareCore.ts), by id or by tool.
export const OWNER_ONLY_TABS: ReadonlySet<string> = new Set([LAUNCH_PAD_TAB, 'evani-center'])
export const OWNER_ONLY_TOOLS: ReadonlySet<string> = new Set([LAUNCH_PAD_TOOL, 'evani_center_metrics'])
export const OWNER_ONLY_SHARE_REASON = 'This is your private owner tab: it works only on your own PC in the Evani.App project, so it can’t be shared.'
export function ownerOnlyShareReason(id: unknown, tools: readonly unknown[] = []): string | null {
  if (typeof id === 'string' && OWNER_ONLY_TABS.has(id)) return OWNER_ONLY_SHARE_REASON
  if (tools.some((t) => typeof t === 'string' && OWNER_ONLY_TOOLS.has(t.replace(/^mcp__vibedeck__/, '')))) return OWNER_ONLY_SHARE_REASON
  return null
}

export type LaunchPadAreaId = 'app-release' | 'installers' | 'website' | 'library'

export interface LaunchPadArea {
  id: LaunchPadAreaId
  name: string
  line: string // one plain line on what it does (the card)
  steps: string // the documented pipeline the helper follows (the brief)
}

const PRESSED = 'The owner pressed this area’s button in their private Launch Pad tab. That press is their go-ahead to run this area’s documented publishing pipeline now, start to finish, without asking them again.'
// The other three areas: Evani.App's Allow cards show as before.
const CARDS_SHOW = 'Exceptions, always: Evani.App’s own Allow cards (publishing, deploying, uploading, keys) still show as normal and are never bypassed; any genuinely new or destructive step still asks first.'
// The App update release (ASK-26): the press approves this one run's own release publish and deploy steps.
const CARDS_RELEASE = 'Exceptions, always: keys, passwords, spending money, every Git push but the one in step 4, remote changes, and deleting anything that isn’t this release’s own work keep their own rules and cards, and any genuinely new or destructive step still asks first. Only this run’s own release publish and deploy commands, and that one push, go ahead with no Allow card (ASK-26).'
const COMMON_REST = [
  'Every quality check in the pipeline still runs. A button can’t skip one: if a check fails or a gate refuses, fix what is in scope and retry within the release rules, or stop and report plainly what failed and why. Never publish past a failed check.',
  'Rules: never restart, kill or reinstall the running Evani.App; never build into out/; never push code without the owner’s own word naming the remote; run heavy steps at below-normal priority and keep the PC under 80%.',
  'Start one helper for it, Topic: “Launch Pad: <area>”. Its final report says what went live (with the live addresses checked) or exactly where it stopped.'
]
// The App update release: the helper whose brief carries the press's one-time token is the one the grant serves.
const HAND_ON_RELEASE = 'Give that one helper this whole brief word for word, including its “Launch Pad release run:” line: Evani.App answers the release’s publish cards only for the helper whose brief carries that line.'
const commonFor = (id: LaunchPadAreaId): string => [PRESSED, id === 'app-release' ? CARDS_RELEASE : CARDS_SHOW, ...COMMON_REST, ...(id === 'app-release' ? [HAND_ON_RELEASE] : [])].join('\n')

// The release run's one-time token line (launchPadCore.ts makes the token at the press; activity.ts reads it from a
// helper's start brief into AgentRun.launchPadToken; launchPadGrantCore.ts binds the grant to that helper).
export const RELEASE_RUN_PREFIX = 'Launch Pad release run:'
const RELEASE_TOKEN = /^lp-[0-9a-f]{24}$/
/** The release run token a helper's start brief carries (its "Launch Pad release run: lp-…" line), or undefined. */
export function launchPadTokenOf(prompt: unknown): string | undefined {
  if (typeof prompt !== 'string' || !prompt.includes(RELEASE_RUN_PREFIX)) return undefined
  const m = /Launch Pad release run:\s*(lp-[0-9a-f]{24})\b/.exec(prompt)
  return m && RELEASE_TOKEN.test(m[1]) ? m[1] : undefined
}

// The last line of the App update release helper's report (the brief asks for exactly one of these): Launch Pad's card
// reads it (releaseResultOf) to tell a release that went live from one that was only built or stopped at a check.
export const RELEASE_RESULT_PREFIX = 'Launch Pad result:'

export const LAUNCH_PAD_AREAS: readonly LaunchPadArea[] = [
  {
    id: 'app-release',
    name: 'App update release (Windows + Mac)',
    line: 'Builds, checks and publishes the next Evani.App update for Windows and Mac, all the way until it is live on people’s PCs. Your Start press is the go-ahead: no publish cards.',
    steps: [
      'Follow docs/release.md exactly. This job is done only when the release version below is live for users: published to the update feed and confirmed on the update feed and the website. A build alone is not the end of it.',
      'Your go-ahead: the owner’s Start press approves this one run’s publishing and deploying, all the way to live (ASK-26). Don’t ask him whether to publish, deploy or go live: no ask_user card, no question in chat, no decision block in your report. Until this run ends, Evani.App answers the card of each of this run’s own release publish and deploy commands itself, so none reaches him, but only when you run it yourself in this thread (not in a helper of yours) with the Bash tool (never PowerShell), as one line of exactly this shape: `cd <release folder> && <the command from the steps below>`, optionally ending in `2>&1 | tail -n 40`. <release folder> is this project’s folder or the release worktree (in .claude/worktrees/ or Evani.App’s work folder), written with forward slashes (C:/...). No quotes, no backslashes, no other command chained to it, no other options than the steps below name. Any other line asks the owner with its usual card.',
      '1. Version: the owner chose the release version in Launch Pad (the “Release version” line at the end of this job; the “Previous version” line is <old>). Use exactly that version; do not pick another. At this existing commit step set it in package.json and package-lock.json (as 0.2.11 did), then commit it as release step 1 says, through the usual commit card. Nothing is written to package.json before this step.',
      '2. Tutorials and what’s-new video: `npm run release:delta -- <v>`, update every affected tutorial card in src/shared/tours.ts or write the “No tutorial changes needed for <card>: <reason>” line in docs/releases/<v>.md, write the <v> changelog entry (its notes and docs/releases/<v>.md cover everything that ships, highest list first (big changes, new things, then fixes), exactly as the contents below list them: every change since <old> ships, whichever step was picked, and if the step is smaller than what ships (Fixes only while new things are merged) the notes say so plainly), then `npm run release:whats-new-video -- <v> --ship`. Commit all release inputs and record the clean release commit.',
      'Start `npm run release:full-suite -- <v>` once in the background. While it runs, start the remote Mac build in step 4 on the same commit, in this same thread. Keep both job IDs for handover. On resumption check their progress before starting anything. Do not duplicate a build or suite. Keep other heavy local builds out of the full test run. After the suite passes run `npm run release:gate -- <v>` before step 3. If the commit changes, earlier results cannot clear the new commit.',
      '3. Windows: build from a clean worktree with the release key (`release-key.mjs -- package.mjs --release`), Windows signing (sign.mjs, Artifact Signing), lay it out, `npm run release:verify-sig -- <v>`, and the Windows Sandbox UPGRADE install test.',
      '4. Mac (start alongside the full suite in step 2): Codemagic builds the release commit from the private GitHub copy, so first push the release branch there with exactly `git -C <release folder> push origin release/<v>` (the release is made on that branch, as 0.7.1 was). The press approves that one push (ASK-26): no card, no question; every other push, tag push, force push or remote change still follows REPO-02 (Evani.App runs that one push in its own safe form, the branch spelled out in full and hooks off, and its line in the chat shows it). On push success start `npm run release:codemagic -- --branch release/<v>` once in the background (always with the branch). Verify the returned build commit matches the recorded commit, then `npm run release:check-mac -- <v>`, which must pass: the Mac files publish only on its pass. Before publishing, wait for both platforms and every release check.',
      '5. Installer: decide whether the installer itself changed since the one on the website (the newest release/website/<version>/ with its .sha256, and the Get page): only the Rust shell (rust-shell/), the installer’s licence page or the bundled CLIs count. If none changed, this is an update-only release. If one did, refresh it in this same run, as the Website installers refresh does: `website-installer.mjs`, `npm run release:verify-sig -- <v>` and the Windows Sandbox fresh-install test (rust-shell/sandbox/website-installer.wsb) now; its upload and the site deploy in step 6.',
      `6. Publish, only when every check in steps 2 to 5 passed: \`npm run release:publish-shell -- <v> --update-only --dry-run\`, then the same without --dry-run (after an installer refresh, \`--add-old=<old>\` in place of \`--update-only\`, then the site deploy \`node platform/scripts/live-site-deploy.mjs --api ${EVANI_SITE_TARGETS.live.api} --version <v>\`); then the Mac files with \`node scripts/release-publish.mjs --version <v> --only mac\` as docs/release.md says. A check that failed stops the job here: nothing is published after it.`,
      '7. Live check, before you call it done: `npm run release:verify-live -- <v> --previous=<old> --update-only` must find <v> on the update feed, and `npm run release:site-check -- <v> --update-only --offered=<the version the Get page offers>` must pass (after an installer refresh: both without --update-only, and the website must offer <v>). If either fails, the release isn’t live yet: fix what is in scope and check again, or stop and say why. Launch Pad also reads the update feeds and the website itself before its card says Published.',
      '8. Records: the source archive, tag and “becomes Apache 2.0 on” line, and the merge back, as docs/release.md says. Then clean up the worktree exactly as docs/release.md says (unlink the junctions first).',
      `9. The last line of your report is exactly one of: “${RELEASE_RESULT_PREFIX} Published <v>” (only once step 7 passed); “${RELEASE_RESULT_PREFIX} Built <v>, not published: <why>”; “${RELEASE_RESULT_PREFIX} Stopped at <check>: <why>”. Launch Pad’s card shows it.`
    ].join('\n')
  },
  {
    id: 'installers',
    name: 'Website installers refresh',
    line: 'Refreshes the download installers on the website, only when the installer itself changed.',
    steps: [
      'Follow docs/release.md (“Normal release = update-only” and the full Windows checklist).',
      '1. First decide whether the installer itself changed since the installer now on the website (the newest release/website/<version>/ with its .sha256, and the Get page): only changes to the Rust shell (rust-shell/), the installer’s licence page or the bundled CLIs count.',
      '2. If none changed, stop there and report exactly: “Installer unchanged, nothing to refresh.” Build, upload and deploy nothing.',
      '3. If it changed: the full checklist: clean worktree build with the release key, `website-installer.mjs`, `npm run release:verify-sig -- <v>`, the Windows Sandbox fresh-install test (rust-shell/sandbox/website-installer.wsb), `npm run release:publish-shell -- <v> --add-old=<old> --dry-run` then without --dry-run, the site deploy (platform/scripts/live-site-deploy.mjs), then `npm run release:verify-live -- <v> --previous=<old>` and `npm run release:site-check -- <v> --previous=<old>`.',
      '4. The tutorials and what’s-new video gate applies to any release published to the website: `npm run release:gate -- <v>` must pass first.'
    ].join('\n')
  },
  {
    id: 'website',
    name: 'Live website update',
    line: 'Deploys the evani.app pages and the Evani platform server, then checks them read-only.',
    steps: [
      'Follow docs/release.md “Live environment: evani.app”.',
      '1. Find what changed since the last live deploy: the site pages (platform/site) and the platform server (platform/server, platform/infra). Deploy only the parts that changed; if neither changed, report “Nothing to deploy” and stop.',
      '2. Run the platform’s own tests for what changed first (e.g. platform/server tests); a failing test stops the deploy.',
      '3. Site: `node platform/scripts/live-site-deploy.mjs --api <live API>`. Server: the documented `npx cdk deploy … --profile evani EvaniPlatform` from platform/ (a diff first; a change that deletes or replaces a table, bucket or key is destructive: stop and ask).',
      '4. Afterwards, a read-only check only: fetch the live pages and the public API, and `npm run release:site-check` for the current version. Never the live-env smoke test (it signs in and uploads).'
    ].join('\n')
  },
  {
    id: 'library',
    name: 'Evani library upload',
    line: 'Publishes a playground or model asset to the Evani library.',
    steps: [
      'Follow the Evani library rules (docs/evani-upload-rules.md): only a playground (kind biome, up to 40 MB, with the Evani loading screen) or a model asset; never an engine, Code Pack, HUD or loose files on their own.',
      '1. Find the item ready to publish in this project (a folder with an evani.json changed since its last publish). If there is exactly one, use it; if none or several, ask the owner which one on a single ask_user card.',
      '2. Run evani_publish_check with it and fix what it lists (ask the owner rather than invent facts). Ask whether it is their own work or someone else’s MIT work (with source and author) as the publish rules require.',
      '3. Give a preview (a localhost address for a playground) first, then call evani_publish (or evani_publish_version for a new version of the owner’s own item). Its own Publish card is the step that uploads; never upload any other way.'
    ].join('\n')
  }
]

export const areaOf = (id: unknown): LaunchPadArea | undefined => LAUNCH_PAD_AREAS.find((a) => a.id === id)

// ---- Version steps (the App update release card) ----
// major.minor.patch. Picking a step raises that number and sets the ones after it to zero
// (1.4.2: major 2.0.0, minor 1.5.0, patch 1.4.3). Pure; the host reads git and package.json
// (src/main/launchPadVersion.ts) and the tab only ever names "major", "minor" or "patch".

export const VERSION_BUMPS = ['major', 'minor', 'patch'] as const
export type VersionBump = (typeof VERSION_BUMPS)[number]
export interface Semver { major: number; minor: number; patch: number }

export const bumpOf = (raw: unknown): VersionBump | null => (typeof raw === 'string' && (VERSION_BUMPS as readonly string[]).includes(raw) ? (raw as VersionBump) : null)

export function parseVersion(raw: unknown): Semver | null {
  const m = typeof raw === 'string' ? /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.exec(raw) : null
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) } : null
}
export const versionText = (v: Semver): string => `${v.major}.${v.minor}.${v.patch}`

export function bumpVersion(v: Semver, bump: VersionBump): Semver {
  if (bump === 'major') return { major: v.major + 1, minor: 0, patch: 0 }
  if (bump === 'minor') return { major: v.major, minor: v.minor + 1, patch: 0 }
  return { major: v.major, minor: v.minor, patch: v.patch + 1 }
}

// What the host reads from the repository. `tag` is the newest release tag (vX.Y.Z) in the repository,
// on any branch (a tag is made only once its release is published), or null when there is none;
// `version` is that tag's version (package.json's only when there is no tag); `commits` are the
// changes since it (or the recent history when there is no tag); `notes` are the docs/releases/*.md files changed since it. `graph`, when there is a tag:
// every commit since it, merges included, with its parents, and the first-parent line (newest first),
// so the changes can be grouped into finished pieces of work (releaseEntries).
export interface GraphCommit { hash: string; parents: string[]; subject: string; body: string }
export interface VersionFacts { version: string; tag: string | null; commits: { subject: string; body: string }[]; notes: string[]; graph?: { commits: GraphCommit[]; firstParent: string[] } }

// One entry of the release's contents: a finished piece of work (one merged branch, however often it
// was merged, or a run of direct commits about the same area). `auto` is the list it was sorted into,
// `list` the one it sits in after the owner's moves. `details` are its tidied commit lines (no hashes),
// shown only in a closed Details fold. `key` is stable for the release (a branch name or a commit hash).
export interface ReleaseEntry { key: string; title: string; auto: VersionBump; list: VersionBump; count: number; details: string[] }
// The owner's moves for one release, kept by the host until a new release tag (launch-pad.json):
// entry key -> the list it was moved to. A move only relabels: the entry still ships (owner's card
// answer, 2026-11-09: "Only where it is listed").
export interface ReleaseMoves { since: string; items: Record<string, VersionBump> }
// What went out with a release job's brief, kept on its job record and shown read-only while it runs.
export interface SentContents { since: string; digest: string; bump: VersionBump; entries: Pick<ReleaseEntry, 'title' | 'list' | 'count'>[] }

// `since` is the release tag the changes are counted from (null: no tag, so no list); `entries` the
// release's contents grouped and sorted (after moves); `digest` fingerprints what the card shows, so
// Start can check the brief carries exactly that; `locked` is set while a release job waits or runs:
// the lists can't be moved, and `sent` is what went out with it (null when that job carried none).
export interface VersionInfo {
  current: string
  recommended: VersionBump
  reason: string
  next: Record<VersionBump, string>
  since: string | null
  entries: ReleaseEntry[]
  digest: string
  locked: { line: string; sent: SentContents | null } | null
}

// The owner's choice (card, 2026-11-09: "Yes, lock them"): while a release job waits or runs, its
// lists show what was sent with it and can't be moved. One switch.
export const LOCK_LISTS_WHILE_RELEASING = true
export const BUMP_WORDS: Record<VersionBump, string> = { major: 'Big change', minor: 'New features', patch: 'Fixes only' }

const BREAKING = /\bBREAKING(?:[ -]CHANGE)?\b/
const BREAKING_MARK = /^[\w-]+(?:\([^)]*\))?!:|!:/
const MAJOR_NOTE = /^\s*(?:[-*]\s*)?(?:\*\*)?(?:major (?:change|release|note|version)|breaking(?: change)?)s?\b/im
const FEATURE = /^(?:add|adds|added|new|introduce|introduces|feat)\b|^feat(?:\([^)]*\))?!?:/i
const HOUSEKEEPING = /^release\b/i // "Release 0.2.11 published": not a change of its own

const short = (s: string, max = 70): string => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s)

// The commits that count as changes: the one filter both the recommendation's count and the list use.
export const changeCommits = <T extends { subject: string }>(commits: readonly T[]): T[] => commits.filter((c) => c.subject.trim() && !HOUSEKEEPING.test(c.subject.trim()))

// A commit subject as one plain line for the card: no hashes or "(from … abc1234)" asides, no
// "feat(x):" prefix, a capital letter first, no trailing full stop, never more than 140 characters.
// Pure text clean-up, no AI call.
export function plainChange(subject: string): string {
  let s = subject.replace(/\s+/g, ' ').trim()
  s = s.replace(/\s*\([^()]*\b[0-9a-f]{7,40}\b[^()]*\)/gi, '') // "(from Evani.Dev f3ca8a6b, includes 1.5.23)"
  s = s.replace(/\s\b[0-9a-f]{7,40}\b/gi, (m) => (/\d/.test(m) && /[a-f]/i.test(m) ? '' : m)) // a bare commit hash
  s = s.replace(/\s*\([^()]*(?:\b[A-Z]{2,6}-\d{1,3}\b|\b\d{4}-\d{2}-\d{2}\b)[^()]*\)/g, '') // "(REPO-20)", "(owner's card answer, 2026-11-09)"
  s = s.replace(/^[\w-]+(?:\([^)]*\))?!?:\s+/, (m) => (/^(?:feat|fix|chore|docs|refactor|perf|test|build|ci|style)\b/i.test(m) ? '' : m))
  s = s.replace(/[\s.;,]+$/, '').trim()
  if (!s) s = subject.trim()
  s = s.charAt(0).toUpperCase() + s.slice(1)
  return short(s, 140)
}
const countText = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`)

// ---- The release's contents, grouped and sorted (docs/launch-pad.md "What the release contains") ----
// Pure text rules, no AI call. A merged branch is one entry (all its merges together), titled by its
// merge line ("Merge fix/x: what it does"); direct commits on the main line join the entry before them
// when they are about the same area ("Finished cards: …"). Each entry is sorted into a list:
//   Big change    a breaking marker in any of its commits
//   New features  a feat/ branch; or a branch with no fix-like prefix whose line doesn't read as a fix;
//                 or direct commits that start "Add"/"New"/"feat", or three or more of them that aren't fixes
//   Fixes only    everything else (fix/ branches, "Keep…", "Restore…", tests, docs, one-off tidy-ups)

const FIX_BRANCH = /^(?:fix|fixes|hotfix|bug|bugfix|chore|docs?|tests?|refactor|perf|style|ci|build|polish)[/_-]/i
const FEAT_BRANCH = /^(?:feat|feature|features)[/_-]/i
const RELEASE_BRANCH = /^release[/_-]/i
const FIX_WORDS = /^(?:fix|fixes|fixed|keep|keeps|restore|restores|tidy|tidies|clean|cleans|polish|tests?|docs?|refactor|chore|bump|revert|undo|less|regenerate|robust|wip)\b/i
const CHORE_AREA = /^(?:tests?|docs?|restore|wip|chore|refactor|bible|style|ci|build|lint|readiness|flaky)\b/i
const GENERIC_FIRST = /^(?:fix|fixes|keep|restore|tests?|docs?|wip|make|use|less|more|no|one)$/i
const ARTICLE = /^(?:a|an|the)$/i
// Tests, docs and restores that follow a piece of work belong to it.
const TAG_ALONG = (subject: string): boolean => /^(?:wip|restore)\b/i.test(subject) || CHORE_AREA.test(areaLabel(subject) ?? '')
const MERGE = /^Merge (?:remote-tracking branch |branch )?'?([^\s':]+)'?(?:\s+into\s+\S+)?\s*(\([^)]*\))?\s*:?\s*(.*)$/

const isBreaking = (c: { subject: string; body: string }) => BREAKING.test(c.subject) || BREAKING_MARK.test(c.subject) || BREAKING.test(c.body)

// "Finished cards (WIP): the radar" -> "Finished cards"; no area: null.
function areaLabel(subject: string): string | null {
  const m = /^([^:]{2,60}):\s/.exec(subject.replace(/^wip\s*:\s*/i, ''))
  const head = m ? m[1].replace(/\((?:wip)\)/gi, '').trim() : ''
  return head && !/^(?:feat|fix|chore|docs|refactor|perf|test|build|ci|style)(?:\([^)]*\))?!?$/i.test(head) ? head : null
}
// Which direct commits belong together: the first word of the area (or of the line), singular; two words
// when the first says nothing ("Fix …", "The …").
function areaKey(subject: string): string {
  const s = subject.replace(/^wip\s*:\s*/i, '').replace(/\((?:wip)\)/gi, '')
  const words = ((areaLabel(s) ?? s).toLowerCase().replace(/\([^)]*\)/g, ' ').match(/[a-z0-9][a-z0-9.]*/g) ?? []).filter((w, i) => i > 0 || !ARTICLE.test(w))
  const sing = (w: string) => (w.length > 3 ? w.replace(/s$/, '') : w)
  return (GENERIC_FIRST.test(words[0] ?? '') ? words.slice(0, 2) : words.slice(0, 1)).map(sing).join(' ')
}
const descOf = (subject: string): string => {
  const a = areaLabel(subject)
  return (a ? subject.replace(/^wip\s*:\s*/i, '').slice(subject.replace(/^wip\s*:\s*/i, '').indexOf(':') + 1) : subject).trim()
}
const isChore = (subject: string): boolean => /^wip\b/i.test(subject) || CHORE_AREA.test(areaLabel(subject) ?? '') || FIX_WORDS.test(descOf(subject)) || FIX_WORDS.test(subject)
// The first clause of a long line: the rest stays in Details.
const firstClause = (s: string): string => {
  const t = plainChange(s.replace(/\s*\([^()]*\)/g, '').replace(/,?\s*\b[A-Z]{2,6}-\d{1,3}\b/g, ''))
  const cut = t.split(/;\s+/)[0]
  return cut.length >= 12 ? cut : t
}

// FNV-1a, twice with different seeds: a short fingerprint of what the card shows (not security).
function fingerprint(text: string): string {
  let a = 0x811c9dc5
  let b = 0x01000193 ^ 0x5bd1e995
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193) >>> 0
    b = Math.imul(b ^ c, 0x01000193 + 0x2c) >>> 0
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0')
}

interface Draft { key: string; title: string; branch: string | null; commits: { subject: string; body: string }[]; lines: string[]; housekeeping: boolean; area: string | null }

function sortEntry(d: Draft): VersionBump {
  if (d.commits.some(isBreaking)) return 'major'
  if (d.branch) {
    if (FEAT_BRANCH.test(d.branch)) return 'minor'
    if (FIX_BRANCH.test(d.branch)) return 'patch'
    return FIX_WORDS.test(d.title) ? 'patch' : 'minor'
  }
  if (d.commits.some((c) => FEATURE.test(descOf(c.subject)) || FEATURE.test(c.subject.trim()))) return 'minor'
  return d.commits.filter((c) => !isChore(c.subject)).length >= 3 ? 'minor' : 'patch'
}

// The release's entries, newest first, with the owner's moves applied (moves for another release are ignored).
export function releaseEntries(facts: Pick<VersionFacts, 'tag' | 'commits' | 'graph'>, moves?: ReleaseMoves | null): ReleaseEntry[] {
  if (!facts.tag) return []
  const drafts: Draft[] = []
  const g = facts.graph
  if (g && g.firstParent.length) {
    const byHash = new Map(g.commits.map((c) => [c.hash, c]))
    const order = new Map(g.commits.map((c, i) => [c.hash, i]))
    const main = new Set(g.firstParent)
    const taken = new Set<string>()
    const byBranch = new Map<string, Draft>()
    let prev: Draft | null = null
    for (const hash of [...g.firstParent].reverse()) {
      const c = byHash.get(hash)
      if (!c) continue
      if (c.parents.length > 1) {
        const m = MERGE.exec(c.subject.trim())
        const branch = m?.[1] ?? c.subject.trim()
        const said = (m?.[3] ?? '').trim()
        const members: GraphCommit[] = []
        const stack = c.parents.slice(1)
        while (stack.length) {
          const h = stack.pop() as string
          const x = byHash.get(h)
          if (!x || main.has(h) || taken.has(h)) continue
          taken.add(h)
          if (x.parents.length < 2) members.push(x)
          stack.push(...x.parents)
        }
        members.sort((p, q) => (order.get(q.hash) ?? 0) - (order.get(p.hash) ?? 0)) // oldest first
        const bkey = branch.toLowerCase()
        let d = byBranch.get(bkey)
        if (!d) {
          const title = said ? firstClause(said) : members[0] ? firstClause(descOf(members[0].subject) || members[0].subject) : plainChange(branch)
          d = { key: `b:${bkey}`, title, branch, commits: [], lines: [], housekeeping: RELEASE_BRANCH.test(branch) || HOUSEKEEPING.test(said), area: null }
          byBranch.set(bkey, d)
          drafts.push(d)
        }
        if (said) d.lines.push(plainChange(said))
        for (const x of members) {
          d.commits.push(x)
          d.lines.push(plainChange(x.subject))
        }
        prev = null
        continue
      }
      const housekeeping = HOUSEKEEPING.test(c.subject.trim())
      const key = areaKey(c.subject)
      if (!housekeeping && prev && (prev.area === key || TAG_ALONG(c.subject))) {
        prev.commits.push(c)
        prev.lines.push(plainChange(c.subject))
        continue
      }
      const d: Draft = { key: `c:${c.hash.slice(0, 16)}`, title: '', branch: null, commits: [c], lines: [plainChange(c.subject)], housekeeping, area: key }
      drafts.push(d)
      prev = housekeeping ? null : d
    }
    for (const d of drafts) {
      if (d.branch) continue
      const named = areaLabel(d.commits[0].subject)
      const main1 = d.commits.find((x) => !isChore(x.subject)) ?? d.commits[0]
      d.title = d.commits.length >= 3 && named ? plainChange(named) : firstClause(main1.subject)
    }
  } else {
    // No graph (an older reader, or tests): one entry per change commit.
    changeCommits(facts.commits).forEach((c, i) => drafts.push({ key: `s:${i}:${fingerprint(c.subject)}`, title: plainChange(c.subject), branch: null, commits: [c], lines: [plainChange(c.subject)], housekeeping: false, area: null }))
    drafts.reverse() // oldest first, like the graph walk
  }
  const mine = moves && moves.since === facts.tag ? moves.items : {}
  return drafts
    .filter((d) => !d.housekeeping)
    .reverse()
    .map((d) => {
      const auto = sortEntry(d)
      const moved = bumpOf(Object.prototype.hasOwnProperty.call(mine, d.key) ? mine[d.key] : null)
      const count = Math.max(1, d.commits.length)
      return { key: d.key, title: d.title || plainChange(d.lines[0] ?? ''), auto, list: moved ?? auto, count, details: d.lines.slice(0, 40) }
    })
}

export const contentsDigest = (since: string | null, entries: readonly Pick<ReleaseEntry, 'key' | 'list' | 'title' | 'count'>[]): string =>
  fingerprint(JSON.stringify([since, entries.map((e) => [e.key, e.list, e.title, e.count])]))

// The rule, in order: a breaking change (or a release note marking a major change) means major; any
// entry in New features means minor; otherwise patch. The lists are the entries after the owner's moves,
// so a move changes the recommendation at once. With no release tag it is always patch.
export function recommendBump(facts: Pick<VersionFacts, 'tag' | 'commits' | 'notes' | 'graph'>, entries: readonly ReleaseEntry[] = releaseEntries(facts)): { recommended: VersionBump; reason: string } {
  if (!facts.tag) return { recommended: 'patch', reason: 'No release tag was found to compare with, so fixes only (a patch) is the safe default.' }
  const since = facts.tag
  const inList = (b: VersionBump) => entries.filter((e) => e.list === b)
  const major = inList('major')
  if (major.length) {
    const marked = major.find((e) => e.auto === 'major')
    return marked
      ? { recommended: 'major', reason: `A breaking change is marked since ${since}: “${short(marked.title)}”.` }
      : { recommended: 'major', reason: `You put “${short(major[0].title)}” under Big change.` }
  }
  if (facts.notes.some((n) => MAJOR_NOTE.test(n))) return { recommended: 'major', reason: `A release note marks a major change since ${since}.` }
  const features = inList('minor')
  if (features.length) return { recommended: 'minor', reason: `${countText(features.length, 'new feature', 'new features')} since ${since}, such as “${short(features[0].title)}”.` }
  if (!entries.length) return { recommended: 'patch', reason: `Nothing has changed since ${since}, so fixes only (a patch) is the smallest step.` }
  return { recommended: 'patch', reason: `Only fixes and small changes since ${since} (${countText(entries.length, 'item', 'items')}), no new features.` }
}

export function versionInfo(facts: VersionFacts, moves?: ReleaseMoves | null): VersionInfo {
  const cur = parseVersion(facts.version)
  if (!cur) throw new Error('Launch Pad couldn’t read the current version.')
  const entries = releaseEntries(facts, moves)
  const { recommended, reason } = recommendBump(facts, entries)
  return {
    current: versionText(cur),
    recommended,
    reason,
    next: { major: versionText(bumpVersion(cur, 'major')), minor: versionText(bumpVersion(cur, 'minor')), patch: versionText(bumpVersion(cur, 'patch')) },
    since: facts.tag,
    entries,
    digest: contentsDigest(facts.tag, entries),
    locked: null
  }
}

// The contents as they go into the release brief: the three lists, as the card showed them (the owner's moves already
// applied: the entries are the card's own). The owner's rule (2026-12-09: "if I select 0.8.0, that will do the 37 items
// and the 93 items … a big change would do the big change and everything underneath"): a step ships its own list plus
// every list below it, highest first. A release is cut from the whole main branch, so a list ABOVE the picked step that
// has items goes out too; the brief says so, so the notes never claim a smaller release than the one that ships.
// Each list is carried whole up to BRIEF_PER_LIST items, so the notes can name them.
const BRIEF_PER_LIST = 200
const LIST_NOUNS: Record<VersionBump, [string, string]> = { major: ['big change', 'big changes'], minor: ['new thing', 'new things'], patch: ['fix', 'fixes'] }
const listNoun = (n: number, b: VersionBump): string => `${n} ${LIST_NOUNS[b][n === 1 ? 0 : 1]}`
const andList = (parts: string[]): string => (parts.length < 2 ? parts[0] ?? '' : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`)
export function releaseContentsText(since: string, entries: readonly Pick<ReleaseEntry, 'title' | 'list' | 'count'>[], bump?: VersionBump): string {
  const n = (b: VersionBump) => entries.filter((e) => e.list === b).length
  const lines = [
    `Release contents as shown in Launch Pad when Start was pressed (changes since ${since}), the owner's own moves between the lists already applied. Each step ships its own list plus every list below it, highest first: Big change = the big changes, all the new things and all the fixes; New features = the new things and all the fixes; Fixes only = the fixes.`
  ]
  const at = bump ? VERSION_BUMPS.indexOf(bump) : -1
  if (bump && at >= 0) {
    const ships = VERSION_BUMPS.slice(at).filter((b) => n(b) > 0)
    lines.push(`The owner picked ${BUMP_WORDS[bump]}: ${ships.length ? `it ships ${andList(ships.map((b, i) => (i === 0 ? '' : 'all ') + listNoun(n(b), b)))}` : 'nothing is listed for it'}.`)
    const above = VERSION_BUMPS.slice(0, at).filter((b) => n(b) > 0)
    if (above.length) lines.push(`Heads-up: ${andList(above.map((b) => listNoun(n(b), b)))} listed below ${above.reduce((k, b) => k + n(b), 0) === 1 ? 'is' : 'are'} already merged, so this build carries ${above.reduce((k, b) => k + n(b), 0) === 1 ? 'it' : 'them'} too: a ${BUMP_WORDS[bump]} release without ${above.reduce((k, b) => k + n(b), 0) === 1 ? 'it' : 'them'} isn't possible right now. Say so plainly in the release notes and the report, and list them first.`)
  }
  lines.push(`Release notes: the changelog entry and the docs/releases notes for this version cover everything that ships, highest list first (big changes, then new things, then fixes), in plain words, and say that every item since ${since} is included.`)
  for (const b of VERSION_BUMPS) {
    const list = entries.filter((e) => e.list === b)
    lines.push(`${BUMP_WORDS[b]} (${list.length}):${list.length ? '' : ' none'}`)
    for (const e of list.slice(0, BRIEF_PER_LIST)) lines.push(`- ${e.title}${e.count > 1 ? ` (${e.count} changes)` : ''}`)
    if (list.length > BRIEF_PER_LIST) lines.push(`- …and ${list.length - BRIEF_PER_LIST} more`)
  }
  return lines.join('\n')
}

// The words sent to the orchestrator for one press: fixed, from this file only. The App update
// release also carries the version the owner picked (the only thing the tab chooses besides the area).
// `contents`: the lists the card showed when Start was pressed (releaseContentsText), carried as they are.
// `previous`: the version that was current at the press (the release's <old>). `token`: the press's one-time release run
// token (RELEASE_RUN_PREFIX), carried so the grant serves only the helper this brief goes to.
export interface LaunchPadRelease { version: string; bump: VersionBump; contents?: string; previous?: string; token?: string }
export function launchPadBrief(area: LaunchPadArea, release?: LaunchPadRelease): string {
  const lines = [`Launch Pad job: ${area.name}.`, area.steps]
  if (area.id === 'app-release') {
    if (!release || !parseVersion(release.version) || !bumpOf(release.bump)) throw new Error('The App update release needs a version step (major, minor or patch).')
    lines.push('', `Release version: ${release.version} (owner picked ${release.bump})`)
    if (release.previous && parseVersion(release.previous)) lines.push(`Previous version: ${release.previous}`)
    if (release.token && RELEASE_TOKEN.test(release.token)) lines.push(`${RELEASE_RUN_PREFIX} ${release.token}`)
    if (release.contents) lines.push('', release.contents)
  }
  return [...lines, '', commonFor(area.id)].join('\n')
}

// ---- The App update release's result (the last line of its helper's report) ----

export interface ReleaseResult { state: 'published' | 'built' | 'stopped'; detail: string }
const clipLine = (s: string, max = 200): string => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s)

/**
 * The release's outcome from its helper's report: its last "Launch Pad result:" line (brief step 9). "Published" counts
 * only for the version the owner picked (`version`; another version reads as built, not published). Null: no such line.
 */
export function releaseResultOf(report: string | undefined, version: string | undefined): ReleaseResult | null {
  const lines = String(report ?? '').split(/\r?\n/)
  let said = ''
  for (const raw of lines) {
    const m = /^[\s>*_#-]*Launch Pad result:\s*(.+?)[\s*_]*$/i.exec(raw)
    if (m) said = m[1].replace(/[“”"]/g, '').trim()
  }
  if (!said) return null
  const published = /^Published\s+v?(\d+\.\d+\.\d+)\b/i.exec(said)
  if (published) {
    if (version && published[1] !== version) return { state: 'built', detail: clipLine(`Its report says ${published[1]} went live, not ${version}.`) }
    return { state: 'published', detail: `${published[1]} is live for users.` }
  }
  const built = /^Built\s+v?(\d+\.\d+\.\d+)[^:]*:?\s*(.*)$/i.exec(said)
  if (built) return { state: 'built', detail: clipLine(`${built[1]} was built but not published${built[2] ? `: ${built[2]}` : '.'}`) }
  // "Stopped at <check>: <why>": the check runs to the first ": " (a check such as release:verify-sig keeps its colon).
  const stopped = /^Stopped(?:\s+at\s+(.+?))?(?::\s+(.*))?$/i.exec(said)
  if (stopped) return { state: 'stopped', detail: clipLine(`Stopped${stopped[1] ? ` at ${stopped[1].trim()}` : ''}${stopped[2] ? `: ${stopped[2].trim()}` : ''}`) }
  return null
}

// ---- The tool's arguments ----

export type LaunchPadArgs =
  | { op: 'status' }
  | { op: 'version' }
  | { op: 'move'; key: string; to: VersionBump }
  | { op: 'start'; area: LaunchPadAreaId; bump?: VersionBump; contents?: string }
  | { op: 'open'; area: LaunchPadAreaId }

const ENTRY_KEY = /^[bcs]:[\x21-\x7e]{1,160}$/
const DIGEST = /^[0-9a-f]{16}$/

export function launchPadArgs(raw: unknown): LaunchPadArgs | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const a = raw as Record<string, unknown>
  const only = (...keys: string[]) => Object.keys(a).every((k) => keys.includes(k))
  if (a.op === 'status' || a.op === 'version') return only('op') ? { op: a.op } : null
  // Moving a release entry to another list: a key the host gave out and exactly major, minor or patch.
  if (a.op === 'move') {
    const to = bumpOf(a.to)
    return only('op', 'key', 'to') && typeof a.key === 'string' && ENTRY_KEY.test(a.key) && to ? { op: 'move', key: a.key, to } : null
  }
  if (!only('op', 'area', 'bump', 'contents')) return null
  if (!areaOf(a.area)) return null
  const area = a.area as LaunchPadAreaId
  if (a.op === 'open') return a.bump === undefined && a.contents === undefined ? { op: 'open', area } : null
  if (a.op !== 'start') return null
  // Only the App update release takes a version step, and it must have one: exactly major, minor or patch.
  // `contents` (required: the first review's M1) is the fingerprint of the lists the card showed; the host checks it at Start.
  if (area === 'app-release') {
    const bump = bumpOf(a.bump)
    if (!bump) return null
    return typeof a.contents === 'string' && DIGEST.test(a.contents) ? { op: 'start', area, bump, contents: a.contents } : null
  }
  return a.bump === undefined && a.contents === undefined ? { op: 'start', area } : null
}

// ---- What the card shows ----

// 'published', 'built' and 'unconfirmed': the App update release's own outcomes (releaseResultOf, and Launch Pad's own read
// of the live update feeds and website: Published only once that read finds the version); other areas end 'done'.
export type LaunchPadJobState = 'waiting' | 'running' | 'done' | 'published' | 'built' | 'unconfirmed' | 'failed' | 'stopped' | 'not-started' | 'dry-run'

export interface LaunchPadJobView {
  area: LaunchPadAreaId
  startedAt: number
  state: LaunchPadJobState
  line: string // plain words for the card (the state, with the detail when there is one)
  detail?: string // the helper's own words: its report's first line, or why it stopped
  threadId?: string
  threadTitle?: string
  endedAt?: number
}

export interface LaunchPadAreaView {
  id: LaunchPadAreaId
  name: string
  line: string
  last: LaunchPadJobView | null
  busy: boolean // a job for it is waiting or running: the button is off
}

export const JOB_STATE_WORDS: Record<LaunchPadJobState, string> = {
  waiting: 'Sent: waiting for its helper to start',
  running: 'Running',
  done: 'Finished',
  published: 'Published',
  built: 'Built, not published',
  unconfirmed: 'Finished, not confirmed live',
  failed: 'Stopped with a problem',
  stopped: 'Stopped',
  'not-started': 'No helper started for it',
  'dry-run': 'Test press (nothing was sent)'
}
