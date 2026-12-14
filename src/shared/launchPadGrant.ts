// The one-run release grant (ASK-26; docs/launch-pad.md "Start means live"): which steps it may answer. The owner's Start
// press on Launch Pad's App update release card approves that one release run's own publish and deploy steps, nothing else.
// The store (who holds a grant, for which run, until when) is src/main/launchPadGrantCore.ts; this file only reads a step.
//
// Strict on purpose (the first review's M2, M4, M5, S1, S2, S4): a step is covered only when the WHOLE line has exactly
// one of these shapes, and anything else, or anything in doubt, keeps its card:
//
//   cd <release folder> && <one release command> [2>&1] [| tail -n N] [| head -n N]
//   git -C <release folder> push origin release/<version>          (or: cd <release folder> && git push origin release/<version>)
//
//   - Bash only. A PowerShell line is never covered: PowerShell reads quotes, backslashes and separators differently from
//     Bash (a line Bash reads as one command can be two in PowerShell), so it is never proven here.
//   - Only these characters: letters, digits, space and . _ : / = - & | >. No quotes, no backslash, no $ ~ * ? # ! % ; ( )
//     { } [ ] < @ ^ ` ' ", no tab or new line: nothing can be hidden, expanded or chained that the reading below can't see.
//   - <release folder>: this project's own folder or one of its worktrees (isReleaseFolder: the folder's shape here,
//     and in the app also git's own word that it is a worktree of this repository). Every line names its folder: the
//     shell's working folder carries over between steps, so a line without one could run anywhere.
//   - <one release command>: a bare `npm run <release script> [-- args]` or `node <release file> [args]` (no path to
//     another program, no npm or node options), whose arguments match that script's own pinned list (RELEASE_SPECS):
//     exactly the picked version in its place, no other or older version where the release's version goes, no
//     options that pick another build, folder, site, app or branch, or skip a check (--from, --allow-dirty, --project,
//     --relay-from, --app, --notes, ...).
//   - The push (the owner's card answer, 2026-11-20: "Cover it too"): the helper writes exactly
//     `push origin release/<version>`, from a release folder whose origin push address is the private GitHub copy
//     (isPrivateOrigin, read from git in the app). Evani.App never runs those words, nor any line in the helper's shell:
//     it pushes itself (the `push` answer; src/main/launchPadGitCore.ts pushReleaseBranch, the third review's M1 and S4),
//     from a throwaway copy of its own that reads no git settings at all (no system, global, folder or worktree file, no
//     GIT_* variable from anywhere): the release commit, to the private copy's fixed address, the branch spelled out in
//     full on both sides, unforced, hooks off. So no setting anyone can write (a push mapping, a push address, a
//     url.*.insteadOf rewrite, a [remote "<that address>"] section, a hook, a receive-pack program) can turn it into a
//     forced, other-branch or other-place push or run a program, and the helper's step only shows its result. It is still
//     refused when the folder's settings show tampering (pushConfigRisk; the second review's S1, the third's M1).
//     No force, tags, other branch, ref, remote, URL or option.
//   - A release command runs only from a folder whose release scripts and npm scripts are the main branch's as they were
//     when the owner pressed Start (releaseScriptsRisk, read from git in the app; the third review's S1 and S2): a helper
//     can't first edit what `npm run release:...` or `node scripts/...` really runs, add a pre or post script, or bring
//     back an older version of them, and nothing merged after the press counts.
//   - And Evani.App never runs the helper's words for it (the fourth review's S2): the step is answered with its own line
//     (the `run` answer, releaseRunLine), which goes through neither npm nor the helper's PATH: Git for Windows' own
//     `env`, by its full path (a path with a space, which no shell function can take the name of), empties the
//     environment, switches to the release folder and starts Node.js by its full path from its install folder (signature
//     checked, src/main/launchPadToolsCore.ts) on the release file, with Windows' own variables, the release's keys by
//     name (their values never written into the line) and a PATH of Node's, Git's and Windows' folders only. So a
//     program in a node_modules/.bin, in ~/bin or earlier on the path, npm's settings files (folder, user or global) and
//     NODE_OPTIONS can't put anything in front of the release script.
//   - The Mac files publish (release-publish --only mac) only after Evani.App itself ran the Mac check, right then, and
//     saw it pass (the `macCheck` answer; src/main/launchPadMacCore.ts, the third review's S5): a record a helper wrote
//     by hand never lets them through.
//   - and Evani.App's Bypass gate calls the line publishing live (bypassGate.ts 'publish-live'; a payment anywhere is
//     'spend' and never covered), or it is that push.
// Every other push, remote change, key, password, spending, delete and every other tool keep their own rules and cards.
// Pure (no Electron, no Node): tests/launchPadGrant.test.mjs.

import { gateOf } from './bypassGate'
import { EVANI_SITE_TARGETS } from './evaniSite'

/** The release pipeline's npm scripts (package.json, docs/release.md) and the files they run. Only these run under the grant. */
export const RELEASE_NPM_SCRIPTS: ReadonlySet<string> = new Set([
  'release:publish',
  'release:publish-shell',
  'release:codemagic',
  'release:verify-sig',
  'release:verify-live',
  'release:check-mac',
  'release:mac-client-check',
  'release:site-check',
  'release:prepare-upgrade-test',
  'release:delta',
  'release:gate',
  'release:disruptive-check',
  'release:full-suite',
  'release:whats-new-video'
])

// One script's pinned arguments. `pos`: the positional words, in order, before any option ('V': exactly the picked
// version; 'older': a version below it). `flags`: --name (true) or --name=<value> (a pattern for the value).
// `options`: --name <value> as two words. `need`: options or flags it must have. Each may appear once.
type Value = true | RegExp | ((value: string) => boolean) | 'V' | 'P' | 'BRANCH'
interface Spec { pos: readonly ('V' | 'older')[]; flags?: Readonly<Record<string, Value>>; options?: Readonly<Record<string, Value>>; need?: readonly string[] }
const SEMVER_VALUE = /^\d+\.\d+\.\d+$/
// The one API address the site deploy may point the live site at: the live Evani server Evani.App itself uses
// (src/shared/evaniSite.ts EVANI_SITE_TARGETS.live.api; docs/release.md "Live environment").
const LIVE_API = (v: string): boolean => v === EVANI_SITE_TARGETS.live.api

export const RELEASE_SPECS: Readonly<Record<string, Spec>> = {
  // update-only, or an installer refresh that keeps the previous version's feed file (--add-old=<the previous version>)
  'publish-shell': { pos: ['V'], flags: { '--update-only': true, '--dry-run': true, '--add-old': 'P' } },
  // the Mac files of this version only; always named (S4), never another build folder or a dirty build. Windows files
  // go through publish-shell, so a Windows-only or both-platforms line here is never covered (the second review's S5).
  'release-publish': { pos: [], options: { '--version': 'V', '--only': /^mac$/ }, flags: { '--update-only': true, '--dry-run': true }, need: ['--version', '--only'] },
  // the release branch of this version only, in the default app and workflow; always named (S5: without it the script
  // builds whatever branch the folder is on)
  codemagic: { pos: [], options: { '--branch': 'BRANCH' }, flags: { '--dry-run': true }, need: ['--branch'] },
  'verify-sig': { pos: ['V'] },
  'verify-live': { pos: ['V'], flags: { '--update-only': true, '--previous': 'P' } },
  'check-mac': { pos: ['V'] },
  'mac-client-check': { pos: [], flags: { '--hash': true } },
  'site-check': { pos: ['V'], flags: { '--update-only': true, '--previous': 'P', '--offered': SEMVER_VALUE, '--offered-mac': SEMVER_VALUE, '--windows': SEMVER_VALUE } },
  'prepare-upgrade-test': { pos: ['older', 'V'] },
  delta: { pos: ['V'], flags: { '--json': true, '--since': /^v\d+\.\d+\.\d+$/ } },
  gate: { pos: ['V'], flags: { '--windows': true } },
  'disruptive-check': { pos: ['V'] },
  'full-suite': { pos: ['V'] },
  'whats-new-video': { pos: ['V'], flags: { '--ship': true, '--text-check': true } },
  // the evani.app site, to the live Pages project the script itself picks, for this version (S4)
  'live-site-deploy': { pos: [], options: { '--api': LIVE_API, '--version': 'V' }, flags: { '--dry-run': true }, need: ['--api', '--version'] }
}

const NPM_SPEC: Readonly<Record<string, string>> = {
  'release:publish': 'release-publish',
  'release:publish-shell': 'publish-shell',
  'release:codemagic': 'codemagic',
  'release:verify-sig': 'verify-sig',
  'release:verify-live': 'verify-live',
  'release:check-mac': 'check-mac',
  'release:mac-client-check': 'mac-client-check',
  'release:site-check': 'site-check',
  'release:prepare-upgrade-test': 'prepare-upgrade-test',
  'release:delta': 'delta',
  'release:gate': 'gate',
  'release:disruptive-check': 'disruptive-check',
  'release:full-suite': 'full-suite',
  'release:whats-new-video': 'whats-new-video'
}

/** The files those scripts run, relative to the release folder, and the site deploy (each with its spec). */
export const RELEASE_FILE_SPEC: Readonly<Record<string, string>> = {
  'scripts/release-publish.mjs': 'release-publish',
  'scripts/codemagic-fetch.mjs': 'codemagic',
  'scripts/release/publish-shell.mjs': 'publish-shell',
  'scripts/release/verify-sig.mjs': 'verify-sig',
  'scripts/release/verify-live.mjs': 'verify-live',
  'scripts/release/check-mac.mjs': 'check-mac',
  'scripts/release/mac-client-check.mjs': 'mac-client-check',
  'scripts/release/site-check.mjs': 'site-check',
  'scripts/release/prepare-upgrade-test.mjs': 'prepare-upgrade-test',
  'scripts/release/delta.mjs': 'delta',
  'scripts/release/gate.mjs': 'gate',
  'scripts/release/disruptiveCheck.mjs': 'disruptive-check',
  'scripts/release/fullSuite.mjs': 'full-suite',
  'scripts/release/whats-new-video.mjs': 'whats-new-video',
  'platform/scripts/live-site-deploy.mjs': 'live-site-deploy'
}
export const RELEASE_SCRIPT_FILES: readonly string[] = Object.keys(RELEASE_FILE_SPEC)

const SEMVER = /^\d+\.\d+\.\d+$/
// The only characters a covered line may have (see the top of this file).
const LINE_ALPHABET = /^[A-Za-z0-9 ._:/=&|>-]+$/
const REDIRECTS = new Set(['2>&1', '>/dev/null', '2>/dev/null'])
const FILTERS = new Set(['tail', 'head'])

/** What the grant knows about its release when it reads a step. */
export interface ReleaseScope {
  version: string // the version the owner picked
  previous?: string // the version that was current when he pressed Start (the only one --add-old may name)
  // A folder the release may run in: this project or one of its worktrees (the app adds git's own check).
  isReleaseFolder?(folder: string): boolean
  // The release folder's `origin` pushes to the private GitHub copy (the app reads git's push address).
  isPrivateOrigin?(folder: string): boolean
  // Why that folder's git settings could still bend the push (null: none). Unset: the push is never covered.
  pushConfigRisk?(folder: string): string | null
  // Why that folder's release scripts aren't the main branch's (null: they are). Unset: no release command is covered.
  releaseScriptsRisk?(folder: string): string | null
}

const verNum = (v: string): number[] => v.split('.').map(Number)
function older(a: string, b: string): boolean {
  const x = verNum(a)
  const y = verNum(b)
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i]
  return false
}

// A value for one argument kind.
function valueOk(kind: Value, value: string, s: ReleaseScope): boolean {
  if (kind === true) return false // a flag that takes no value
  if (kind === 'V') return value === s.version
  if (kind === 'P') return !!s.previous && value === s.previous
  if (kind === 'BRANCH') return value === releaseBranchOf(s.version)
  return typeof kind === 'function' ? kind(value) === true : kind.test(value)
}

/** Whether a script's arguments are exactly what its pinned list allows for this release (RELEASE_SPECS). */
export function argsAllowed(specId: string, args: readonly string[], s: ReleaseScope): boolean {
  const spec = RELEASE_SPECS[specId]
  if (!spec || !SEMVER.test(s.version)) return false
  let i = 0
  for (const p of spec.pos) {
    const w = args[i++] ?? ''
    if (p === 'V' ? w !== s.version : !(SEMVER.test(w) && older(w, s.version))) return false
  }
  const seen = new Set<string>()
  for (; i < args.length; i++) {
    const w = args[i]
    const eq = /^(--[a-z][a-z-]*)=(.+)$/.exec(w)
    const name = eq ? eq[1] : w
    if (!/^--[a-z][a-z-]*$/.test(name) || seen.has(name)) return false // a second positional, an unknown shape, a repeat
    seen.add(name)
    if (spec.flags && Object.prototype.hasOwnProperty.call(spec.flags, name)) {
      const kind = spec.flags[name]
      if (kind === true ? !!eq : !eq || !valueOk(kind, eq[2], s)) return false
      continue
    }
    if (spec.options && Object.prototype.hasOwnProperty.call(spec.options, name) && !eq) {
      const v = args[++i]
      if (v === undefined || !valueOk(spec.options[name], v, s)) return false
      continue
    }
    return false
  }
  return (spec.need ?? []).every((n) => seen.has(n))
}

/** The plain line the chat shows when the release grant answered a step's card. */
export function releaseGrantNote(version: string, commands: readonly string[]): string {
  const what = commands.join(' ; ').replace(/\s+/g, ' ').trim()
  return `Your Launch Pad Start press for release ${version} approved this release step, so it went ahead with no card: ${what.length > 140 ? `${what.slice(0, 139)}…` : what}.`
}

/** What Evani.App does itself for a covered step before (or in place of) the helper's own line. */
export interface ReleaseTarget { folder: string; version: string }

export type ReleaseStepRead =
  // the release command it runs (plain text) and the folder it runs in. `push`: Evani.App pushes itself and the helper's
  // step only shows the result (releasePushResultLine). `macCheck`: Evani.App runs the Mac check itself first, and the
  // step goes ahead only on its pass.
  | { covered: true; commands: string[]; folder: string; push?: ReleaseTarget; macCheck?: ReleaseTarget; run?: ReleaseRun }
  | { covered: false; why: string }

/**
 * A covered release command as Evani.App runs it (releaseRunLine): `argv` starts with `node` (Evani.App's trusted node
 * takes its place), then the release file and its arguments; the redirects and the tail or head filter the helper's line
 * had, kept as they were.
 */
export interface ReleaseRun { folder: string; argv: string[]; redirects: string[]; filters: string[][] }

export const releaseBranchOf = (version: string): string => `release/${version}`
/** The private GitHub copy the one covered push goes to (its origin push address, read from git in the app). */
export const PRIVATE_COPY_URLS: ReadonlySet<string> = new Set()
export const isPrivateCopyUrl = (url: string): boolean => PRIVATE_COPY_URLS.has(String(url ?? '').trim().toLowerCase())
/** The address the covered push goes to, whatever the folder's remotes say. */
export const PRIVATE_COPY_PUSH_URL = ''

/**
 * The one push as Evani.App runs it, in words for the chat line (the push itself: src/main/launchPadGitCore.ts
 * pushReleaseBranch; proven on throwaway copies in tests/launchPadPush.test.mjs and tests/launchPadReview3.test.mjs):
 * the release commit of `folder`'s release branch, to the private copy's fixed address, the branch spelled out in full
 * on both sides and unforced, hooks off, no submodules, from a throwaway copy that reads no git settings.
 */
export function releasePushCommand(folder: string, version: string, url = PRIVATE_COPY_PUSH_URL): string {
  const ref = `refs/heads/${releaseBranchOf(version)}`
  return `git push --no-verify --no-recurse-submodules ${url} ${ref}:${ref} (Evani.App runs it itself, from a clean copy of ${folder}’s release branch that reads no git settings)`
}

/** Whether a result word is safe to print inside a single-quoted Bash word (it never ends the quote or runs anything). */
const printable = (text: string): string => String(text ?? '').replace(/[^\w .,:/()=+@#-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 600)
/**
 * The line the helper's push step runs in its place once Evani.App has pushed (chat.ts): it only prints what happened,
 * and fails (exit 1) when the push didn't go through, so the helper stops there.
 */
export function releasePushResultLine(r: { ok: boolean; detail: string }): string {
  const words = printable(`${r.ok ? 'Evani.App pushed it itself' : 'Evani.App could not push it'}: ${r.detail}`)
  return `printf '%s\\n' '${words}'${r.ok ? '' : ' && false'}`
}

// Git settings (in any file git reads: system, global, local, worktree, or one they include) that show the folder's
// settings were tampered with, or that could bend a push. The push itself reads none of them (pushReleaseBranch); this
// refusal stays as a second line. Names only are read, never values.
const PUSH_RISK_ANY_SCOPE: readonly [RegExp, string][] = [
  [/^url\./, 'rewrites addresses (url.*.insteadOf, pushInsteadOf)'],
  [/^(include|includeif)\./, 'pulls in another settings file (include)'],
  // Any remote's setting but origin's own address and fetch line: git reads a push address used as a remote name as a
  // remote too, so a [remote "https://github.com/..."] section could move a push to that address (the third review's M1).
  [/^remote\.(?!origin\.(url|fetch)$)/, 'changes where or how a push goes (remote.*)'],
  [/^push\./, 'changes what a push sends (push.*)'],
  [/^core\.(hookspath|sshcommand|gitproxy|askpass|fsmonitor)$/, 'runs or redirects programs (core.hooksPath, sshCommand, gitProxy, askPass, fsmonitor)'],
  [/^http\.(?!sslbackend$)/, 'changes how git talks to GitHub (http.*)'],
  [/^protocol\./, 'allows other transports (protocol.*)']
]

/**
 * Why the folder's git settings could still bend the covered push (null: none). `lines`: the output of
 * `git config --show-scope --name-only --get-regexp .` in that folder ("<scope>\t<name>" per line). Credential settings
 * count only in the folder's own files (local, worktree): the owner's system and global sign-in helpers are his.
 */
export function pushConfigRisk(lines: readonly string[]): string | null {
  for (const raw of lines) {
    const line = String(raw ?? '').trim()
    if (!line) continue
    const tab = line.indexOf('\t')
    const scope = (tab >= 0 ? line.slice(0, tab) : '').trim().toLowerCase()
    const name = (tab >= 0 ? line.slice(tab + 1) : line).trim().toLowerCase()
    for (const [re, what] of PUSH_RISK_ANY_SCOPE) if (re.test(name)) return `a git setting there ${what}: ${name}`
    if (/^credential\./.test(name) && scope !== 'system' && scope !== 'global') return `a git setting there changes how git signs in (${name}, in its ${scope || 'unknown'} settings)`
    if (scope === 'command') return `a git setting is passed in from outside (${name})`
  }
  return null
}

/** Evani.App's own record of the project's main branch (docs/release.md; scripts/release/releaseDelta.mjs MAIN_BRANCH). */
export const RELEASE_MAIN_BRANCH = 'Evani.app'

/**
 * What each release npm script runs, word for word (package.json at the pinned commit must say exactly this, or the
 * release commands are refused; tests/launchPadReview4.test.mjs compares it with package.json). A covered
 * `npm run <script> -- <args>` runs these words, then the args, never npm itself.
 */
export const RELEASE_NPM_RUN: Readonly<Record<string, readonly string[]>> = {
  'release:publish': ['node', 'scripts/release-publish.mjs'],
  'release:codemagic': ['node', 'scripts/codemagic-fetch.mjs'],
  'release:publish-shell': ['node', 'scripts/release/publish-shell.mjs'],
  'release:verify-sig': ['node', 'scripts/release/verify-sig.mjs'],
  'release:verify-live': ['node', 'scripts/release/verify-live.mjs'],
  'release:check-mac': ['node', 'scripts/release/check-mac.mjs'],
  'release:mac-client-check': ['node', 'scripts/release/mac-client-check.mjs'],
  'release:site-check': ['node', 'scripts/release/site-check.mjs'],
  'release:prepare-upgrade-test': ['node', 'scripts/release/prepare-upgrade-test.mjs'],
  'release:delta': ['node', 'scripts/release/delta.mjs'],
  'release:gate': ['node', 'scripts/release/gate.mjs'],
  'release:disruptive-check': ['node', 'scripts/release/disruptiveCheck.mjs'],
  'release:full-suite': ['node', 'scripts/release/fullSuite.mjs'],
  'release:whats-new-video': ['node', 'scripts/run-low.mjs', 'node', 'scripts/release/whats-new-video.mjs']
}

/**
 * The variables a release script may get from the helper's environment, by name only (keys, their ids, and the
 * folders and programs the release scripts read; collected from every file they load). Everything else is left out.
 */
export const RELEASE_PASS_VARS: readonly string[] = [
  'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_TOKEN_2', 'CLOUDFLARE_ACCOUNT_ID',
  'CODEMAGIC_API_TOKEN', 'CODEMAGIC_APP_ID', 'CODEMAGIC_KEY',
  'EVANI_R2_ACCESS_KEY_ID', 'EVANI_R2_SECRET_ACCESS_KEY', 'EVANI_R2_ACCOUNT_ID', 'EVANI_R2_BUCKET', 'EVANI_R2_PREFIX',
  'EVANI_LIVE_FLAG', 'EVANI_DEV_WORK', 'EVANI_STATE_DIR', 'EVANI_TOOLS_DIR', 'EVANI_ENGINES_DIR', 'EVANI_ENGINE_ROOT', 'EVANI_MADE_BY',
  'CHROME_PATH', 'FFMPEG', 'CARGO_HOME', 'CARGO_TARGET_DIR', 'RUSTUP_HOME', 'CLAUDE_CODE_SESSION_ID', 'NODE_ENV', 'XDG_CACHE_HOME', 'CUDA_VISIBLE_DEVICES'
]

/** The trusted programs and Windows' own variables a release line is built from (the app: launchPadToolsCore.ts). */
export interface RunTools {
  env: string // Git for Windows' env.exe, full path
  node: string // Node.js's node.exe, full path
  tail: string
  head: string
  pathDirs: readonly string[] // PATH for the release script: Node's, Git's and Windows' folders only
  systemEnv: Readonly<Record<string, string>> // Windows' own variables, from Evani.App's own process
}

// A Windows path as Git Bash names it (C:/x or C:\x -> /c/x); a path already in that form stays.
const msysPath = (p: string): string => {
  const f = String(p ?? '').replace(/\\/g, '/')
  const m = /^([A-Za-z]):(\/.*)?$/.exec(f)
  return m ? `/${m[1].toLowerCase()}${m[2] ?? '/'}` : f
}
// One word for Bash, single-quoted (nothing inside is expanded).
const sq = (v: string): string => `'${String(v).replace(/'/g, `'\\''`)}'`

/**
 * The line Evani.App answers a covered release command with (see the top of this file): no npm, no helper PATH, no
 * function or alias the helper's shell may have, every program by its full path. Pure.
 */
export function releaseRunLine(r: ReleaseRun, t: RunTools): string {
  const vars = Object.entries(t.systemEnv)
    .filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && k.toUpperCase() !== 'PATH' && typeof v === 'string' && !/[\r\n\0]/.test(v))
    .map(([k, v]) => sq(`${k}=${v}`))
  const pass = RELEASE_PASS_VARS.map((k) => `\${${k}+"${k}=$${k}"}`)
  const argv = r.argv.map((w, i) => (w === 'node' && (i === 0 || r.argv[i - 1] === 'scripts/run-low.mjs') ? sq(msysPath(t.node)) : w))
  const filters = r.filters.map((f) => ` | ${sq(msysPath(f[0] === 'tail' ? t.tail : t.head))} ${f.slice(1).join(' ')}`).join('')
  return [sq(msysPath(t.env)), '-i', '-C', sq(msysPath(r.folder)), ...vars, ...pass, sq(`PATH=${t.pathDirs.map(msysPath).join(':')}`), ...argv, ...r.redirects].join(' ') + filters
}

/** The folders whose files decide what a covered release command really runs (with package.json's release scripts). */
export const RELEASE_GUARD_PATHS: readonly string[] = ['scripts', 'platform/scripts', 'rust-shell/scripts', 'rust-shell/sandbox']
/** Programs npm would find in a node_modules/.bin (the folder's or a parent's) before the real ones when a release script runs `node ...`. */
// Every name Windows would run for them: no extension (Git Bash), and each of PATHEXT's (.js and .wsf open in Windows'
// own script host; the fourth review's S2).
export const SHADOW_BIN_NAMES: readonly string[] = ['node', 'npm', 'npx', 'git', 'bash', 'sh', 'cmd', 'env', 'tail', 'head'].flatMap((n) => [n, ...['.com', '.exe', '.bat', '.cmd', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.msc', '.ps1', '.cpl', '.scr', '.pif', '.lnk'].map((x) => n + x)])
/**
 * npm's per-folder settings files where a covered command runs (they can change the shell or node options npm runs a
 * script with). Only whether one exists is looked at, never what it says (SAFE-29): any one there refuses.
 */
export const NPM_SETTINGS_FILES: readonly string[] = ['.npmrc', 'platform/.npmrc']
/**
 * Copies of Cloudflare's upload tool (wrangler) a deploy could pick up in place of the one it installs itself (the third
 * review's S1; platform/scripts/wranglerPin.mjs refuses them too): any one there refuses.
 */
export const PLANTED_WRANGLER_PATHS: readonly string[] = ['node_modules/wrangler', 'platform/node_modules/wrangler', ...['node_modules', 'platform/node_modules'].flatMap((d) => ['wrangler', 'wrangler.cmd', 'wrangler.ps1', 'wrangler.exe', 'wrangler.bat'].map((n) => `${d}/.bin/${n}`))]

/**
 * Whether package.json's npm scripts are the same in both copies: the WHOLE "scripts" entry (the third review's S1),
 * because `npm run release:x` also runs "prerelease:x" and "postrelease:x", and a release script may call another.
 */
export function samePackageScripts(mine: unknown, main: unknown): boolean {
  const pick = (p: unknown): string | null => {
    const scripts = (p as { scripts?: unknown } | null)?.scripts
    if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return null
    const out = Object.entries(scripts as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return JSON.stringify(out)
  }
  const a = pick(mine)
  return a !== null && a === pick(main)
}

/** A folder as the grant compares it: forward slashes, lower case, Git Bash's /c/ as c:/, no trailing slash. Null: not a plain absolute path. */
export function releaseFolderKey(folder: string): string | null {
  let f = String(folder ?? '').replace(/\\/g, '/')
  const bash = /^\/([a-zA-Z])(\/.*)?$/.exec(f)
  if (bash) f = `${bash[1]}:${bash[2] ?? '/'}`
  if (!/^[a-zA-Z]:\//.test(f)) return null
  f = f.replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase()
  if (f.split('/').some((part) => part === '.' || part === '..')) return null
  return f
}

/**
 * The folders the release may run in, by shape: the project's own folder, one of its `.claude/worktrees/<name>`
 * worktrees (docs/release.md), or a `<name>` folder in this checkout's Evani.App work folder (devWorkRoot). The app
 * also asks git that such a worktree really belongs to this repository (launchPadGrant.ts).
 */
export function releaseFolderShapeOk(folder: string, projectPath: string, workRoot = ''): boolean {
  const f = releaseFolderKey(folder)
  const proj = releaseFolderKey(projectPath)
  if (!f || !proj) return false
  if (f === proj) return true
  const childOf = (parent: string | null) => !!parent && f.startsWith(`${parent}/`) && !f.slice(parent.length + 1).includes('/')
  return childOf(`${proj}/.claude/worktrees`) || childOf(releaseFolderKey(workRoot))
}

// The pushes: `git -C <folder> push origin release/<v>` (or `git push ...` after a cd). Null: not a push at all.
function releasePush(words: readonly string[], cdFolder: string | null, s: ReleaseScope): { ok: true; folder: string; text: string } | { ok: false; why: string } | null {
  if (words[0] !== 'git') return null
  let i = 1
  let folder = cdFolder
  if (words[1] === '-C') {
    if (cdFolder) return { ok: false, why: 'the push names its folder twice' }
    folder = words[2] ?? null
    i = 3
  }
  if (words[i] !== 'push') return { ok: false, why: 'it is a git command other than the release’s one push' }
  if (!folder) return { ok: false, why: 'the push doesn’t say which folder it pushes from (git -C <release folder>)' }
  const rest = words.slice(i + 1)
  if (rest.length !== 2 || rest[0] !== 'origin' || rest[1] !== releaseBranchOf(s.version)) return { ok: false, why: `the push isn’t exactly “push origin ${releaseBranchOf(s.version)}”` }
  if (!s.isReleaseFolder?.(folder)) return { ok: false, why: 'the push isn’t from this project’s own folder or one of its worktrees' }
  if (!s.isPrivateOrigin?.(folder)) return { ok: false, why: 'that folder’s origin doesn’t push to the private GitHub copy' }
  let risk: string | null
  try {
    risk = s.pushConfigRisk ? s.pushConfigRisk(folder) : 'its git settings weren’t checked'
  } catch {
    risk = 'its git settings couldn’t be read'
  }
  if (risk) return { ok: false, why: risk }
  return { ok: true, folder, text: releasePushCommand(folder, s.version) }
}

// The one release command: `npm run <script> [-- args]` or `node <file> [args]`, bare program names only. `spec`: which
// pinned list it matched (RELEASE_SPECS).
function releaseCommand(words: readonly string[], s: ReleaseScope): { text: string; spec: string; argv: string[] } | { why: string } {
  const prog = words[0]
  if (prog === 'npm') {
    if (words[1] !== 'run') return { why: 'npm runs something other than a release script' }
    const spec = NPM_SPEC[words[2] ?? '']
    if (!spec) return { why: `“${words.slice(0, 3).join(' ')}” is not one of the release’s own commands` }
    const rest = words.slice(3)
    if (rest.length && rest[0] !== '--') return { why: 'npm’s own options are never covered' }
    const run = RELEASE_NPM_RUN[words[2] ?? '']
    if (!run) return { why: `“${words.slice(0, 3).join(' ')}” is not one of the release’s own commands` }
    return argsAllowed(spec, rest.slice(1), s) ? { text: words.join(' '), spec, argv: [...run, ...rest.slice(1)] } : { why: `its arguments aren’t the ones ${words[2]} takes for release ${s.version}` }
  }
  if (prog === 'node') {
    const file = (words[1] ?? '').replace(/^\.\//, '')
    const spec = RELEASE_FILE_SPEC[file]
    if (!spec) return { why: 'node runs something other than a release file of this folder' }
    return argsAllowed(spec, words.slice(2), s) ? { text: words.join(' '), spec, argv: ['node', file, ...words.slice(2)] } : { why: `its arguments aren’t the ones ${file} takes for release ${s.version}` }
  }
  return { why: `“${words.slice(0, 3).join(' ')}” is not one of the release’s own commands` }
}

/**
 * Whether the release grant for `scope.version` may answer this step's card. Covered only when the gate calls it
 * publishing live (or it is the one push) and the whole line has one of the shapes at the top of this file.
 */
export function releaseStepOf(tool: string, input: unknown, scope: ReleaseScope | string, projectPath = ''): ReleaseStepRead {
  const s: ReleaseScope = typeof scope === 'string' ? { version: scope } : scope
  if (tool === 'PowerShell') return { covered: false, why: 'a PowerShell line is never covered: run the release step with the Bash tool' }
  if (tool !== 'Bash') return { covered: false, why: 'it is not a shell command of the release' }
  if (!SEMVER.test(String(s?.version ?? ''))) return { covered: false, why: 'the release has no version' }
  const command = typeof (input as { command?: unknown } | null)?.command === 'string' ? String((input as { command: string }).command).trim() : ''
  if (!command) return { covered: false, why: 'it has no command' }
  if (command.length > 600) return { covered: false, why: 'the command is too long to read safely' }
  if (!LINE_ALPHABET.test(command)) return { covered: false, why: 'it has characters a plain release line never needs (quotes, backslashes, $, ;, brackets, wildcards or new lines)' }
  const gate = gateOf(tool, input, projectPath)
  if (gate.kind === 'spend') return { covered: false, why: 'it spends money' }
  const tokens = command.split(/ +/)
  // Its parts: [cd <folder> &&] <command> [| tail ...]. Any other operator, or one in another place, is refused.
  const parts: { words: string[]; after: string | null }[] = [{ words: [], after: null }]
  for (const t of tokens) {
    if (t === '&&' || t === '|') {
      parts[parts.length - 1].after = t
      parts.push({ words: [], after: null })
    } else if (/[&|]/.test(t) && !REDIRECTS.has(t)) return { covered: false, why: 'it chains or backgrounds commands in a way a release line never does' }
    else if (t.includes('>') && !REDIRECTS.has(t)) return { covered: false, why: 'it writes its output into a file' }
    else parts[parts.length - 1].words.push(t)
  }
  if (parts.some((p) => !p.words.length)) return { covered: false, why: 'the command could not be read' }
  let k = 0
  let cdFolder: string | null = null
  if (parts[0].words[0] === 'cd') {
    if (parts[0].words.length !== 2 || parts[0].after !== '&&') return { covered: false, why: 'its change of folder isn’t “cd <release folder> &&”' }
    cdFolder = parts[0].words[1]
    k = 1
  }
  const main = parts[k]
  if (!main || (main.after !== null && main.after !== '|')) return { covered: false, why: 'it runs more than one command' }
  // Its own output may go to the console only: 2>&1 or nowhere, at the end of the command.
  const words = [...main.words]
  const redirects: string[] = []
  while (words.length && REDIRECTS.has(words[words.length - 1])) redirects.unshift(words.pop() as string)
  if (words.some((w) => REDIRECTS.has(w))) return { covered: false, why: 'it redirects in the middle of the command' }
  for (const f of parts.slice(k + 1)) {
    const ok = FILTERS.has(f.words[0]) && ((f.words.length === 2 && /^-\d{1,4}$/.test(f.words[1])) || (f.words.length === 3 && f.words[1] === '-n' && /^\d{1,4}$/.test(f.words[2])))
    if (!ok || (f.after !== null && f.after !== '|')) return { covered: false, why: 'its output filter is more than tail or head' }
  }
  if (parts.length - 1 > k + 2) return { covered: false, why: 'it has more output filters than a release line needs' }
  const push = releasePush(words, cdFolder, s)
  if (push) {
    if (!push.ok) return { covered: false, why: push.why }
    return { covered: true, commands: [push.text], folder: push.folder, push: { folder: push.folder, version: s.version } }
  }
  if (!cdFolder) return { covered: false, why: 'it doesn’t say which folder it runs in: start the line with “cd <release folder> &&”' }
  const r = releaseCommand(words, s)
  if ('why' in r) return { covered: false, why: r.why }
  if (gate.kind !== 'publish-live') return { covered: false, why: 'it is not a publish or deploy step' }
  // Last (the app asks git here): the folder it runs in is this project's or one of its worktrees.
  if (!s.isReleaseFolder?.(cdFolder)) return { covered: false, why: 'it runs in a folder that isn’t this project or one of its worktrees' }
  // And what that command really runs there is the main branch's (package.json's release scripts, the release scripts).
  let changed: string | null
  try {
    changed = s.releaseScriptsRisk ? s.releaseScriptsRisk(cdFolder) : 'its release scripts weren’t checked'
  } catch {
    changed = 'its release scripts couldn’t be read'
  }
  if (changed) return { covered: false, why: changed }
  // Evani.App's own line in its place (the fourth review's S2): the same release file and arguments, by the trusted node.
  const run: ReleaseRun = { folder: cdFolder, argv: r.argv, redirects, filters: parts.slice(k + 1).map((p) => p.words) }
  // The Mac files (release-publish takes --only mac, always): Evani.App runs the Mac check itself first (S5).
  if (r.spec === 'release-publish') return { covered: true, commands: [r.text], folder: cdFolder, macCheck: { folder: cdFolder, version: s.version }, run }
  return { covered: true, commands: [r.text], folder: cdFolder, run }
}
