// Two PCs, one Evani.App version (the owner, 2026-11-15; the Evani Bible's REPO-23, docs/two-pcs.md).
//
// Both PCs build Evani.App from their own copy of this repo and share one private GitHub copy of its Evani.app
// branch. Whichever PC updates first leads; the other follows by itself, straight away:
//
//   drift     each PC compares the commit its running build was made from (the version stamp,
//             vibedeck-build.json) with the shared copy's Evani.app head: when Evani.App opens, every hour,
//             and whenever the shared copy's head moves (a light `git ls-remote` each minute: the other PC's
//             push is the notice).
//   lead      the running build is newer than the shared copy (a Restart & update worked here): its commit is
//             pushed (a normal fast-forward push, never forced), after the push audit (scripts/pushAudit.mjs)
//             and a check that the shared copy is still private.
//   follow    the shared copy is newer: this PC fast-forwards Evani.app to exactly that commit, keeps a save
//             point (a git tag on the version it ran), then starts the same Restart & update as the button.
//   catch-up  the shared copy is newer and this PC has new work of its own too (the normal case: helpers merge on
//             each PC): it keeps a save point and starts its own Restart & update, whose Save to GitHub step puts the
//             two together (one merge commit and test:quick, prepareShip), sends the result and restarts; the other
//             PC then follows that (the owner, 2026-11-19: "Also make updates keep both PCs in step").
//   hold      it would follow, but the owner said Later, is streaming live or has a restart question open: nothing
//             happens and no card is raised; it follows once that's over (followHoldWhy). The restart itself also
//             waits while he streams or uses the PC (restartHoldWhy, wired in pcSync.ts).
//   stop      anything else (unsaved changes other than the app's own files, histories that can't be compared,
//             the audit, a public repo, a sign-in in the address): nothing is changed and the owner gets one plain card.
//
// It never discards, resets, stashes, cleans, rebases or force-pushes: every git command goes through `safeGit`,
// which allows only the read commands, `merge --ff-only`, a tag that doesn't exist yet, a plain push, Restart's one
// merge shape, and one commit shape: the files Evani.App's own tabs save into the folder (APP_SAVED_PATHS), alone.
// Pure: no Electron. The wiring (timers, cards, Restart & update) is src/main/pcSync.ts. Tests: tests/pcSync.test.mjs.

import type { FollowHold, RestartHold, SyncStopReason } from '../shared/pcSync'

export const SYNC_BRANCH = 'Evani.app'
export const SYNC_REMOTE = 'origin'
// git config keys in the folder's own .git/config (never committed): set by scripts/two-pc-sync.mjs.
export const CONFIG_ON = 'evani.twopcsync'
export const CONFIG_REMOTE = 'evani.twopcremote'
// Everything up to this commit was audited by hand before the first push (docs/two-pcs.md, "The first push").
export const CONFIG_AUDITED = 'evani.twopcaudited'

export const HOUR_MS = 60 * 60 * 1000
export const WATCH_MS = 60 * 1000

export type Rel = 'same' | 'ahead' | 'behind' | 'diverged' | 'unknown'

export interface GitResult {
  code: number
  out: string
  err: string
}
export type GitRun = (args: string[]) => Promise<GitResult>

export interface SyncConfig {
  on: boolean
  remote: string
  branch: string
  url: string | null
  audited: string | null
}

export interface SyncFacts {
  config: SyncConfig
  branch: string | null // checked out in the folder
  installed: string | null // the running build's commit
  local: string | null // the branch head in the folder
  remote: string | null // the shared copy's head, after the fetch
  installedVsRemote: Rel
  localVsRemote: Rel
  trackedChanges: number // changed or staged tracked files in the folder (untracked notes don't count)
  changedFiles?: string[] // their names (readFacts fills it): the app's own saved files don't stop a follow
  fetchError?: string
  busy?: string // an update, a pause or a window update is running
  hold?: FollowHold // the owner's own hold (Later, a live stream, a restart question open): following waits, leading doesn't
  lastFollow?: LastFollow | null // the version it last tried to follow
}

// The version it last tried to follow by itself, and how that went when it didn't take (pcSync.ts writes it):
// 'clash' and 'checks' are Restart & update's own stops on putting the two PCs' work together; `reported`: that stop
// was already said in the window and the chat, so the next check doesn't card it again.
export interface LastFollow {
  target: string
  at: number
  outcome?: 'failed' | 'clash' | 'checks'
  reported?: boolean
}

export type SyncAction =
  | { kind: 'off'; why: string }
  | { kind: 'unreachable'; why: string }
  | { kind: 'wait'; why: string }
  | { kind: 'in-step' }
  | { kind: 'lead'; commit: string; base: string }
  | { kind: 'follow'; target: string; pull: boolean }
  // Its own Restart & update brings the other PC's work in (merge + checks) and sends the result: `own`, this PC has new
  // work of its own; `appFiles`, only the app's own saved files (Live Stream banners) are unsaved, committed first.
  | { kind: 'catch-up'; target: string; own: boolean; appFiles: boolean }
  | { kind: 'hold'; target: string; hold: FollowHold }
  | { kind: 'stop'; reason: SyncStopReason; detail?: string }

// ---- Not in the owner's way (the owner, 2026-11-19; REPO-26 (5)) ----
//
// See REPO-26 (5) for the rule. Here: followHoldWhy decides whether a follow may start now (a stream on air, a
// restart card open, a Later within LATER_HOLD_MS; Check now skips it); restartHoldWhy whether its built version may
// restart now (a stream on air; input within IDLE_BEFORE_RESTART_MS unless the owner asked), asked again every
// RESTART_HOLD_RETRY_MS. Running work is never held for it (REPO-16).
export const LATER_HOLD_MS = 2 * 60 * 60 * 1000
export const IDLE_BEFORE_RESTART_MS = 2 * 60 * 1000
export const RESTART_HOLD_RETRY_MS = 60 * 1000

export function followHoldWhy(o: { onAir: boolean; asked: boolean; laterUntil: number; now: number }): FollowHold | undefined {
  if (o.onAir) return 'on-air'
  if (o.asked) return 'asked'
  if (o.laterUntil > o.now) return 'later'
  return undefined
}

// `idleMs`: how long since the last keyboard or mouse input on this PC (null: can't tell, then it doesn't wait for it);
// `manual`: the owner pressed Check now himself, so he isn't interrupted by what he asked for (a stream still holds it).
export function restartHoldWhy(o: { onAir: boolean; idleMs: number | null; manual: boolean }): RestartHold | undefined {
  if (o.onAir) return 'on-air'
  if (!o.manual && o.idleMs !== null && o.idleMs < IDLE_BEFORE_RESTART_MS) return 'in-use'
  return undefined
}

// ---- Files Evani.App's own tabs save into the folder (REPO-26 (3); the owner, 2026-11-19) ----
//
// The Live Stream tab keeps its banners in the repo (liveBannerCore.ts BANNERS_DIR: live/banners/<id>/banner.json and
// its pictures). A save there is the owner's own work, made through the app, not a helper's half-done change, so
// Restart & update commits it (alone, with APP_FILES_MESSAGE) before bringing the other PC's work in, instead of
// stopping on it. Anything else unsaved still stops it, named. A new tab that saves into the repo joins this list.
export const APP_SAVED_PATHS: readonly string[] = ['live/banners/']
export const APP_FILES_MESSAGE = "Live Stream banners: save what Evani.App's Live Stream tab changed (before bringing in the other PC's work)"

// A repo-relative path (git's forward slashes) inside one of APP_SAVED_PATHS, with no way out of it.
export function isAppSaved(p: string): boolean {
  if (!p || p.startsWith('-') || p.startsWith('/') || p.includes('\\') || p.includes(':')) return false
  if (p.split('/').some((s) => s === '..' || s === '.' || s === '')) return false
  return APP_SAVED_PATHS.some((prefix) => p.startsWith(prefix) && p.length > prefix.length)
}

// ---- What may run ----

// Only these git commands ever run. Anything that can lose work (reset, stash, clean, checkout of files,
// rebase, a forced or deleting push, branch -D, tag -f) is refused before it starts.
export class UnsafeGitError extends Error {}

const READ_ONLY = new Set(['rev-parse', 'merge-base', 'status', 'symbolic-ref', 'cat-file', 'ls-remote', 'log', 'rev-list', 'for-each-ref'])

export function checkGitArgs(args: string[]): void {
  const [cmd, ...rest] = args
  const refuse = (why: string) => {
    throw new UnsafeGitError(`Refused \`git ${args.join(' ')}\`: ${why}`)
  }
  if (!cmd) refuse('no command')
  if (READ_ONLY.has(cmd)) return
  switch (cmd) {
    case 'fetch':
      // Into the remote-tracking ref only, never a forced (+) update of anything.
      if (rest.some((a) => a.startsWith('+') || a === '--force' || a === '-f' || a === '--prune' || a === '-p' || a.startsWith('--refmap'))) refuse('a forced or pruning fetch')
      return
    case 'merge':
      // Restart's ship step (prepareShip): the other PC's commit merged in with a merge commit of its own, exactly
      // this shape, and the undo of that one merge when it stops on a clash (nothing else is ever undone).
      if (rest.length === 1 && rest[0] === '--abort') return
      if (rest.length === 5 && rest[0] === '--no-ff' && rest[1] === '--no-edit' && rest[2] === '-m' && rest[3] && !rest[3].startsWith('-') && /^[0-9a-f]{40}$/.test(rest[4])) return
      if (!rest.includes('--ff-only')) refuse('only a fast-forward merge may run')
      if (rest.some((a) => a === '--squash' || a === '--no-ff' || a.startsWith('-s') || a === '--abort' || a === '-X')) refuse('only a plain fast-forward merge may run')
      return
    case 'commit':
      // Only the app's own saved files (saveAppFiles), alone, with the one fixed message: never -a, --amend or a
      // hook-skipping commit, never any other file.
      if (rest.length < 6 || rest[0] !== '--quiet' || rest[1] !== '--only' || rest[2] !== '-m' || rest[3] !== APP_FILES_MESSAGE || rest[4] !== '--') refuse('only the app’s own saved files may be committed')
      if (!rest.slice(5).every(isAppSaved)) refuse('only the app’s own saved files may be committed')
      return
    case 'push': {
      if (rest.some((a) => /^(?:-f|--force|--force-with-lease|--force-if-includes|--mirror|--delete|-d|--prune|--all|--tags|--no-verify)(?:=|$)/.test(a))) refuse('a forced, deleting or hook-skipping push')
      const specs = rest.filter((a) => !a.startsWith('-')).slice(1)
      if (specs.length !== 1) refuse('one ref at a time')
      if (specs.some((s) => s.startsWith('+') || s.startsWith(':') || !s.includes(':'))) refuse('a forced or deleting refspec')
      return
    }
    case 'tag':
      // Make a new tag only: no -f, no -d.
      if (rest.some((a) => a.startsWith('-'))) refuse('only a new lightweight tag')
      if (rest.length !== 2) refuse('a tag name and a commit')
      return
    case 'config':
      if (rest[0] === '--get' || rest[0] === '--get-all') return
      if (rest.length === 2 && /^evani\.twopc[a-z]+$/.test(rest[0])) return
      if (rest[0] === '--unset' && /^evani\.twopc[a-z]+$/.test(rest[1] ?? '')) return
      refuse('only the sync’s own evani.twopc* settings may change')
      return
    case 'remote':
      if (rest[0] === 'get-url') return
      refuse('remotes are only read')
      return
    default:
      refuse('not a command the sync uses')
  }
}

// Wrap a runner so every call is checked first.
export function safeGit(run: GitRun): GitRun {
  return async (args) => {
    checkGitArgs(args)
    return run(args)
  }
}

// The push that leads: exactly this commit onto the shared branch, fast-forward or refused by GitHub.
export function pushArgs(remote: string, commit: string, branch = SYNC_BRANCH): string[] {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new UnsafeGitError(`Refused a push of “${commit}”: a full commit id only`)
  return ['push', '--quiet', remote, `${commit}:refs/heads/${branch}`]
}

// The fetch: only the shared branch, into its remote-tracking ref, without tags.
export const fetchArgs = (remote: string, branch = SYNC_BRANCH): string[] => ['fetch', '--quiet', '--no-tags', remote, `refs/heads/${branch}:refs/remotes/${remote}/${branch}`]

// ---- The shared copy's address ----

// Only https://github.com/<owner>/<repo>[.git], with no sign-in in it (Git Credential Manager keeps that).
export function remoteUrlProblem(url: string | null): 'url-has-sign-in' | 'not-github' | null {
  if (!url) return 'not-github'
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return 'not-github'
  }
  if (u.username || u.password) return 'url-has-sign-in'
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com') return 'not-github'
  if (!/^\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+?(?:\.git)?\/?$/.test(u.pathname)) return 'not-github'
  if (u.search || u.hash) return 'url-has-sign-in'
  return null
}

// owner/repo from the address, for the privacy check.
export function repoOf(url: string): { owner: string; repo: string } | null {
  try {
    const m = /^\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(new URL(url).pathname)
    return m ? { owner: m[1], repo: m[2] } : null
  } catch {
    return null
  }
}

// GitHub's own answer to a request with no sign-in: a private repo is "not found" (404); a public one answers 200.
// Nothing secret is sent. true = private, false = public, null = couldn't tell (offline): then nothing is pushed.
export function privacyFrom(status: number, body: unknown): boolean | null {
  if (status === 404) return true
  if (status === 200 && body && typeof body === 'object' && 'private' in body) return (body as { private: unknown }).private === true
  return null
}

// ---- Reading where things stand ----

const ok = (r: GitResult) => r.code === 0
const line = (r: GitResult) => r.out.trim().split(/\r?\n/)[0] ?? ''
// Exit 124 is git.ts's "stopped at its time limit" (a stall, not a refusal): say so instead of "git exited with 124".
const firstErr = (r: GitResult) => (r.err || r.out).trim().split(/\r?\n/).find((l) => l.trim()) ?? (r.code === 124 ? 'git timed out waiting for GitHub' : `git exited with ${r.code}`)

export async function readConfig(run: GitRun): Promise<SyncConfig> {
  const get = async (key: string) => {
    const r = await run(['config', '--get', key])
    return ok(r) ? line(r) : null
  }
  const on = (await get(CONFIG_ON)) === 'true'
  const remote = (await get(CONFIG_REMOTE)) || SYNC_REMOTE
  // The address exactly as written in .git/config (not git's url.*.insteadOf rewrite), so a sign-in written into it is seen.
  const url = /^[A-Za-z0-9._-]+$/.test(remote) ? await get(`remote.${remote}.url`) : null
  return { on, remote, branch: SYNC_BRANCH, url, audited: await get(CONFIG_AUDITED) }
}

export async function resolve(run: GitRun, ref: string): Promise<string | null> {
  const r = await run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  return ok(r) && /^[0-9a-f]{40}$/.test(line(r)) ? line(r) : null
}

// Where `a` stands against `b`.
export async function relation(run: GitRun, a: string | null, b: string | null): Promise<Rel> {
  if (!a || !b) return 'unknown'
  if (a === b) return 'same'
  const [ha, hb] = [await resolve(run, a), await resolve(run, b)]
  if (!ha || !hb) return 'unknown'
  if (ha === hb) return 'same'
  if ((await run(['merge-base', '--is-ancestor', ha, hb])).code === 0) return 'behind'
  if ((await run(['merge-base', '--is-ancestor', hb, ha])).code === 0) return 'ahead'
  return 'diverged'
}

export async function trackedChanges(run: GitRun): Promise<number> {
  const r = await run(['status', '--porcelain', '--untracked-files=no'])
  return ok(r) ? r.out.split(/\r?\n/).filter((l) => l.trim()).length : 0
}

// The tracked files with changes (changed, staged or deleted; both names of a rename), as git names them.
export async function trackedChangedFiles(run: GitRun): Promise<string[]> {
  const r = await run(['status', '--porcelain=v1', '-z', '--untracked-files=no'])
  if (!ok(r)) return []
  const parts = r.out.split('\0')
  const out: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]
    if (e.length < 4) continue
    out.push(e.slice(3))
    if (e[0] === 'R' || e[0] === 'C') {
      i++
      if (parts[i]) out.push(parts[i]) // the old name of a rename or copy
    }
  }
  return [...new Set(out)]
}

// A few file names for one plain line: "a, b, c and 2 more".
export function namesLine(files: readonly string[], max = 3): string {
  return `${files.slice(0, max).join(', ')}${files.length > max ? ` and ${files.length - max} more` : ''}`
}

export type AppFilesOutcome =
  | { kind: 'clean' } // nothing tracked is changed
  | { kind: 'saved'; files: string[] } // only the app's own files were changed: committed, alone
  | { kind: 'left'; files: string[] } // other changes too, and the caller can live with them (a fast-forward)
  | { kind: 'stop'; reason: 'uncommitted'; detail: string } // something else is unsaved: named, nothing touched

// Before the other PC's work comes in: commit the files Evani.App's own tabs saved (APP_SAVED_PATHS) so they never
// block it. Anything else unsaved stops it (or, with `tolerate`, is left as it is for a fast-forward), and then
// nothing at all is committed. Never an add, stash, reset or clean.
export async function saveAppFiles(run: GitRun, o: { tolerate?: boolean } = {}): Promise<AppFilesOutcome> {
  const files = await trackedChangedFiles(run)
  if (!files.length) return { kind: 'clean' }
  const other = files.filter((f) => !isAppSaved(f))
  if (other.length) return o.tolerate ? { kind: 'left', files } : { kind: 'stop', reason: 'uncommitted', detail: namesLine(other) }
  const c = await run(['commit', '--quiet', '--only', '-m', APP_FILES_MESSAGE, '--', ...files])
  if (!ok(c)) return { kind: 'stop', reason: 'uncommitted', detail: `${namesLine(files)} couldn’t be saved: ${plainFetchError(firstErr(c))}` }
  return { kind: 'saved', files }
}

// Everything decideSync needs. `fetch: false` reads what the last fetch left (the light watch fetches first itself).
export async function readFacts(run: GitRun, o: { installed: string | null; fetch?: boolean; busy?: string; hold?: FollowHold; lastFollow?: SyncFacts['lastFollow'] }): Promise<SyncFacts> {
  const config = await readConfig(run)
  const base: SyncFacts = {
    config,
    branch: null,
    installed: o.installed,
    local: null,
    remote: null,
    installedVsRemote: 'unknown',
    localVsRemote: 'unknown',
    trackedChanges: 0,
    ...(o.busy ? { busy: o.busy } : {}),
    ...(o.hold ? { hold: o.hold } : {}),
    lastFollow: o.lastFollow ?? null
  }
  if (!config.on) return base
  if (remoteUrlProblem(config.url)) return base
  if (o.fetch !== false) {
    const f = await run(fetchArgs(config.remote, config.branch))
    if (!ok(f)) return { ...base, fetchError: firstErr(f) }
  }
  const branchR = await run(['symbolic-ref', '--short', '-q', 'HEAD'])
  const local = await resolve(run, `refs/heads/${config.branch}`)
  const remote = await resolve(run, `refs/remotes/${config.remote}/${config.branch}`)
  return {
    ...base,
    branch: ok(branchR) ? line(branchR) : null,
    local,
    remote,
    installedVsRemote: await relation(run, o.installed, remote),
    localVsRemote: await relation(run, local, remote),
    trackedChanges: await trackedChanges(run),
    changedFiles: await trackedChangedFiles(run)
  }
}

// ---- Deciding ----

export function decideSync(f: SyncFacts, o: { manual?: boolean } = {}): SyncAction {
  if (!f.config.on) return { kind: 'off', why: 'Keeping your two PCs on the same version is off on this PC.' }
  const urlProblem = remoteUrlProblem(f.config.url)
  if (urlProblem === 'url-has-sign-in') return { kind: 'stop', reason: 'url-has-sign-in' }
  if (urlProblem) return { kind: 'off', why: 'Evani.App’s folder on this PC has no shared GitHub copy to follow.' }
  if (!f.installed) return { kind: 'off', why: 'This copy of Evani.App wasn’t built from its folder, so it has no version to compare.' }
  if (f.fetchError) return { kind: 'unreachable', why: plainFetchError(f.fetchError) }
  if (f.busy) return { kind: 'wait', why: f.busy }
  if (!f.remote) return { kind: 'off', why: 'The shared GitHub copy has no Evani.app branch yet.' }
  switch (f.installedVsRemote) {
    case 'same':
      return { kind: 'in-step' }
    case 'ahead':
      return { kind: 'lead', commit: f.installed, base: f.remote }
    // The shared copy has work this build doesn't: follow it. ('diverged': the running build also has some GitHub
    // doesn't, e.g. its push failed; Restart & update puts the two together all the same.)
    case 'behind':
    case 'diverged': {
      if (f.branch !== f.config.branch) return { kind: 'stop', reason: 'wrong-branch' }
      // Unsaved files stop it, named; the app's own saved files (Live Stream banners) don't: Restart & update commits them first.
      const other = f.changedFiles ? f.changedFiles.filter((p) => !isAppSaved(p)) : null
      if (other ? other.length > 0 : f.trackedChanges > 0)
        return { kind: 'stop', reason: 'uncommitted', detail: other ? namesLine(other) : `${f.trackedChanges} changed file${f.trackedChanges === 1 ? '' : 's'}` }
      const appFiles = !!f.changedFiles?.length
      // Tried this exact version already and it didn't take: once is enough unless the owner presses Check now.
      if (!o.manual && f.lastFollow?.target === f.remote) return { kind: 'stop', reason: lastFollowStop(f.lastFollow) }
      // The owner said Later, is streaming live, or has a restart question open: not now (Check now still goes).
      if (!o.manual && f.hold) return { kind: 'hold', target: f.remote, hold: f.hold }
      const lr = f.localVsRemote
      if (lr === 'unknown') return { kind: 'stop', reason: 'diverged' }
      // Nothing of its own in the folder: a plain fast-forward, as before.
      if (!appFiles && (lr === 'same' || lr === 'behind')) return { kind: 'follow', target: f.remote, pull: lr === 'behind' }
      return { kind: 'catch-up', target: f.remote, own: lr === 'ahead' || lr === 'diverged' || f.installedVsRemote === 'diverged', appFiles }
    }
    default:
      // Can't compare (the running build's commit isn't in this folder): nothing is guessed.
      return { kind: 'stop', reason: 'diverged' }
  }
}

// The card for a version that was tried and didn't take, by how it went.
export function lastFollowStop(l: LastFollow): SyncStopReason {
  return l.outcome === 'clash' ? 'merge-conflict' : l.outcome === 'checks' ? 'merge-checks' : 'update-failed'
}

// git's own words, made short and plain (never a URL or anything after "https://").
export function plainFetchError(err: string): string {
  const e = err.replace(/https?:\/\/\S+/g, 'GitHub').replace(/['"]?(?:[A-Za-z]:[\\/]|(?<=^|[\s'"])\/)[^\s'"]*['"]?/g, 'the shared copy')
  if (/^git timed out waiting for GitHub/i.test(e)) return 'GitHub didn’t answer in time (this PC may be busy)'
  if (/could not resolve host|unable to access|timed out|network|connection/i.test(e)) return 'no connection'
  if (/authentication|credential|could not read username|403|401|terminal prompts disabled|logon failed/i.test(e)) return 'GitHub sign-in needed on this PC'
  if (/not found|repository .* does not exist|does not appear to be a git repository/i.test(e)) return 'the shared copy wasn’t found'
  if (/non-fast-forward|rejected|\(would clobber/i.test(e)) return 'the shared copy’s history was rewritten'
  return e.slice(0, 120)
}

// ---- Acting ----

export interface SyncDeps {
  run: GitRun // already wrapped in safeGit
  now(): Date
  // The push audit of base..commit (scripts/pushAudit.mjs): what blocks, in plain words; [] = clean. `shared`: the
  // shared copy's head, whose history decides which files are newer versions of what GitHub already has.
  audit(range: string, shared?: string | null): Promise<string[]>
  // Is the shared copy private? (privacyFrom on GitHub's answer; null = couldn't tell)
  isPrivate(url: string): Promise<boolean | null>
  // Start Restart & update, exactly as its Restart now button (pauseControl.beginUpdate).
  startUpdate(): Promise<void>
}

export type ActOutcome =
  | { kind: 'pushed'; commit: string }
  | { kind: 'following'; target: string; savePoint: string | null; merge?: boolean }
  | { kind: 'stop'; reason: SyncStopReason; detail?: string }
  | { kind: 'unreachable'; why: string }

// The save point's tag: the version this PC ran before following (docs/undo-update.md's naming).
export function savePointTag(now: Date, target: string): string {
  return `save-point/${now.toISOString().slice(0, 10)}-before-sync-${target.slice(0, 8)}`
}

// Lead: push the running build's commit, fast-forward only, after the audit and the privacy check.
export async function lead(a: Extract<SyncAction, { kind: 'lead' }>, f: SyncFacts, d: SyncDeps): Promise<ActOutcome> {
  const url = f.config.url
  if (!url || remoteUrlProblem(url)) return { kind: 'stop', reason: 'url-has-sign-in' }
  const priv = await d.isPrivate(url)
  if (priv === null) return { kind: 'unreachable', why: 'couldn’t check the shared copy is private' }
  if (!priv) return { kind: 'stop', reason: 'public-repo' }
  // What leaves this PC: the commits after the shared copy's head, minus what was audited by hand before the first push.
  const range = [a.base && `^${a.base}`, f.config.audited && `^${f.config.audited}`, a.commit].filter(Boolean).join(' ')
  const blocked = await d.audit(range, a.base)
  if (blocked.length) return { kind: 'stop', reason: 'audit', detail: blocked.slice(0, 3).join('; ') }
  const r = await d.run(pushArgs(f.config.remote, a.commit, f.config.branch))
  if (r.code !== 0) return { kind: 'stop', reason: 'push-refused', detail: plainFetchError(firstErr(r)) }
  // The tracking ref now matches, so the next check reads "in step".
  await d.run(fetchArgs(f.config.remote, f.config.branch))
  return { kind: 'pushed', commit: a.commit }
}

// Follow: fast-forward the folder to exactly the shared copy's head, keep a save point, then Restart & update.
export async function follow(a: Extract<SyncAction, { kind: 'follow' }>, f: SyncFacts, d: SyncDeps): Promise<ActOutcome> {
  // Checked again right before acting: nothing may have changed in the folder since the facts were read.
  if ((await trackedChanges(d.run)) > 0) return { kind: 'stop', reason: 'uncommitted' }
  const tag = await keepSavePoint(f, a.target, d)
  if (a.pull) {
    const m = await d.run(['merge', '--ff-only', '--quiet', a.target])
    if (m.code !== 0) return { kind: 'stop', reason: 'pull-refused', detail: plainFetchError(firstErr(m)) }
  }
  const head = await resolve(d.run, `refs/heads/${f.config.branch}`)
  if (head !== a.target) return { kind: 'stop', reason: 'pull-refused', detail: 'the folder isn’t on that version after the merge' }
  await d.startUpdate()
  return { kind: 'following', target: a.target, savePoint: tag }
}

// The version this PC ran, tagged before anything moves (an existing tag of that name is kept as it is).
async function keepSavePoint(f: SyncFacts, target: string, d: SyncDeps): Promise<string | null> {
  if (!f.installed) return null
  const name = savePointTag(d.now(), target)
  if (await resolve(d.run, `refs/tags/${name}`)) return name
  const t = await d.run(['tag', name, f.installed])
  return t.code === 0 ? name : null
}

// Catch up: this PC has work of its own as well, so it can't simply fast-forward. Nothing is merged here: its own
// Restart & update does that in its Save to GitHub step (prepareShip: the app's own saved files committed first, one
// merge commit, test:quick against the head before it, a clash undone, nothing pushed on a stop), then builds, sends
// the result to GitHub and restarts, and the other PC follows that. Only the save point is made here.
export async function catchUp(a: Extract<SyncAction, { kind: 'catch-up' }>, f: SyncFacts, d: SyncDeps): Promise<ActOutcome> {
  // Checked again right before acting: an unsaved file other than the app's own stops it, named, before anything moves.
  const other = (await trackedChangedFiles(d.run)).filter((p) => !isAppSaved(p))
  if (other.length) return { kind: 'stop', reason: 'uncommitted', detail: namesLine(other) }
  const tag = await keepSavePoint(f, a.target, d)
  await d.startUpdate()
  return { kind: 'following', target: a.target, savePoint: tag, merge: true }
}

// ---- Restart & update ships first (the owner, 2026-11-15) ----
//
// See REPO-26 (3): a Restart & update is ready only once its version is on the shared GitHub copy.
// Two steps, wired in pauseControl.ts through pcSync.ts:
//   prepareShip  before the new version is built: the other PC's newer work comes into the folder first, so the build
//                has both. Behind: a fast-forward. Gone apart: one merge commit, then the type-check and the nearest
//                tests (npm run test:quick against the pre-merge head); a clash undoes that one merge and stops, and
//                nothing is pushed. Failing checks stop too (the merge stays for Evani AI to fix; nothing is pushed).
//   ship         once it is built and test-started: its commit goes to the shared copy (privacy check, push audit,
//                a plain fast-forward push). A refusal or no connection holds the restart and tries again; GitHub
//                having moved on in the meantime means the build is made again (prepareShip merges it first).

export type PrepOutcome =
  | { kind: 'skip'; why: string } // the sync is off here: Restart & update goes as before
  | { kind: 'go'; merged?: string; pulled?: boolean; offline?: string; saved?: string[] } // build now (offline: ship tries again later; saved: the app's own files committed first)
  | { kind: 'stop'; reason: SyncStopReason; detail?: string }

export type ShipOutcome =
  | { kind: 'skip'; why: string }
  | { kind: 'sent'; commit: string; already: boolean } // on the shared copy: the restart may go
  | { kind: 'retry'; why: string } // not this time: hold the restart and try again
  | { kind: 'rebuild'; why: string } // the shared copy moved on: bring it in and build again
  | { kind: 'stop'; reason: SyncStopReason; detail?: string } // can't go safely: hold, nothing sent

export interface ShipDeps {
  run: GitRun // already wrapped in safeGit
  audit(range: string, shared?: string | null): Promise<string[]>
  isPrivate(url: string): Promise<boolean | null>
  // The checks after a merge: npm run test:quick against `base` (the folder's head before the merge).
  checks(base: string): Promise<{ ok: boolean; why?: string }>
}

export const MERGE_MESSAGE = "Merge the other PC's Evani.app (two-PC sync, before Restart & update)"

// Is the sync on, with a plain address? (Off: Restart & update doesn't wait for GitHub.)
async function shipConfig(run: GitRun): Promise<{ config: SyncConfig } | { skip: string } | { stop: SyncStopReason }> {
  const config = await readConfig(run)
  if (!config.on) return { skip: 'the two-PC sync is off on this PC' }
  const p = remoteUrlProblem(config.url)
  if (p === 'url-has-sign-in') return { stop: 'url-has-sign-in' }
  if (p) return { skip: 'Evani.App’s folder has no shared GitHub copy' }
  return { config }
}

export async function prepareShip(d: ShipDeps): Promise<PrepOutcome> {
  const c = await shipConfig(d.run)
  if ('skip' in c) return { kind: 'skip', why: c.skip }
  if ('stop' in c) return { kind: 'stop', reason: c.stop }
  const { config } = c
  let f = await d.run(fetchArgs(config.remote, config.branch))
  // One stalled fetch (the time limit, exit 124) on a busy PC is usually a blip: ask once more before giving up.
  if (f.code === 124) f = await d.run(fetchArgs(config.remote, config.branch))
  // Can't reach GitHub now: build anyway; the ship step after the build holds the restart until it can.
  if (!ok(f)) return { kind: 'go', offline: plainFetchError(firstErr(f)) }
  const branchR = await d.run(['symbolic-ref', '--short', '-q', 'HEAD'])
  if (!ok(branchR) || line(branchR) !== config.branch) return { kind: 'stop', reason: 'wrong-branch' }
  let local = await resolve(d.run, `refs/heads/${config.branch}`)
  const remote = await resolve(d.run, `refs/remotes/${config.remote}/${config.branch}`)
  if (!local) return { kind: 'stop', reason: 'no-version' }
  if (!remote) return { kind: 'go' } // no shared branch yet: the ship step makes it
  let rel = await relation(d.run, local, remote)
  if (rel === 'same' || rel === 'ahead') return { kind: 'go' }
  if (rel === 'unknown') return { kind: 'stop', reason: 'diverged' }
  // The other PC has newer work: what Evani.App's own tabs saved into the folder (Live Stream banners) is committed
  // first, alone, so it never blocks bringing that work in. Behind with other changes too: the fast-forward as before.
  const app = await saveAppFiles(d.run, { tolerate: rel === 'behind' })
  if (app.kind === 'stop') return app
  const saved = app.kind === 'saved' ? { saved: app.files } : {}
  if (app.kind === 'saved') {
    local = await resolve(d.run, `refs/heads/${config.branch}`)
    if (!local) return { kind: 'stop', reason: 'no-version' }
    rel = await relation(d.run, local, remote) // behind becomes gone apart: one merge, below
  }
  if (rel === 'behind') {
    const m = await d.run(['merge', '--ff-only', '--quiet', remote])
    if (!ok(m)) return { kind: 'stop', reason: 'pull-refused', detail: plainFetchError(firstErr(m)) }
    return { kind: 'go', pulled: true, ...saved }
  }
  if (rel !== 'diverged') return { kind: 'stop', reason: 'diverged' }
  // Gone apart: merge, only on a folder with nothing uncommitted (so undoing a clash loses nothing).
  const left = await trackedChangedFiles(d.run)
  if (left.length) return { kind: 'stop', reason: 'uncommitted', detail: namesLine(left) }
  const m = await d.run(['merge', '--no-ff', '--no-edit', '-m', MERGE_MESSAGE, remote])
  if (!ok(m)) {
    // A clash leaves the merge half done: undo exactly that one (only when it is ours), and push nothing.
    const mergeHead = await resolve(d.run, 'MERGE_HEAD')
    if (mergeHead === remote) await d.run(['merge', '--abort'])
    return { kind: 'stop', reason: 'merge-conflict', detail: conflictDetail(m) }
  }
  const merged = await resolve(d.run, 'HEAD')
  if (!merged) return { kind: 'stop', reason: 'merge-conflict' }
  const checks = await d.checks(local)
  if (!checks.ok) return { kind: 'stop', reason: 'merge-checks', detail: checks.why }
  return { kind: 'go', merged, ...saved }
}

// Why the checks after merging the other PC's version didn't pass, in a few plain words (pcSync.ts mergeChecks):
// `code` the exit code of scripts/test-quick.mjs, `tail` the end of its output, `timedOut` our own 30-minute limit.
export function mergeChecksWhy(code: number | null, tail: string, timedOut = false): string {
  if (timedOut || code === 124) return 'the checks ran out of time on this busy PC'
  if (/must not be committed/.test(tail)) return 'your other PC’s changes hold files that must not go to GitHub'
  if (/type-check failed/.test(tail)) return 'the type-check failed'
  return 'some tests failed'
}

// The files that clashed, in a few words (git's "CONFLICT (content): Merge conflict in <file>" lines).
export function conflictDetail(r: GitResult): string {
  const all = `${r.out}\n${r.err}`
  const files = [...all.matchAll(/CONFLICT \([^)]*\): (?:Merge conflict in )?(\S+)/g)].map((m) => m[1])
  if (files.length) return namesLine(files)
  // git stopped before merging: files here that it would have to overwrite (listed one per line, indented).
  const blocked = /would be overwritten by merge:\s*\n((?:[ \t]+\S.*\n?)+)/.exec(all)
  if (blocked) return `${namesLine(blocked[1].split(/\r?\n/).map((l) => l.trim()).filter(Boolean))} would be overwritten`
  return ''
}

// `commit`: the commit the built version was made from (its version stamp).
export async function ship(commit: string | null, d: ShipDeps): Promise<ShipOutcome> {
  const c = await shipConfig(d.run)
  if ('skip' in c) return { kind: 'skip', why: c.skip }
  if ('stop' in c) return { kind: 'stop', reason: c.stop }
  const { config } = c
  if (!commit || !/^[0-9a-f]{40}$/.test(commit)) return { kind: 'stop', reason: 'no-version' }
  const f = await d.run(fetchArgs(config.remote, config.branch))
  if (!ok(f)) return { kind: 'retry', why: plainFetchError(firstErr(f)) }
  const remote = await resolve(d.run, `refs/remotes/${config.remote}/${config.branch}`)
  const rel = remote ? await relation(d.run, commit, remote) : 'ahead'
  if (rel === 'same') return { kind: 'sent', commit, already: true }
  if (rel === 'behind' || rel === 'diverged') return { kind: 'rebuild', why: 'your other PC sent a newer version while this one was being built' }
  if (rel === 'unknown') return { kind: 'retry', why: 'couldn’t compare this version with the shared copy' }
  const priv = await d.isPrivate(config.url!)
  if (priv === null) return { kind: 'retry', why: 'couldn’t check the shared copy is private' }
  if (!priv) return { kind: 'stop', reason: 'public-repo' }
  const range = [remote && `^${remote}`, config.audited && `^${config.audited}`, commit].filter(Boolean).join(' ')
  const blocked = await d.audit(range, remote)
  if (blocked.length) return { kind: 'stop', reason: 'audit', detail: blocked.slice(0, 3).join('; ') }
  const p = await d.run(pushArgs(config.remote, commit, config.branch))
  if (!ok(p)) {
    // Refused because the other PC got there first: build again with its work in.
    const again = await d.run(fetchArgs(config.remote, config.branch))
    const now = ok(again) ? await resolve(d.run, `refs/remotes/${config.remote}/${config.branch}`) : null
    if (now && now !== remote && (await relation(d.run, commit, now)) !== 'ahead') return { kind: 'rebuild', why: 'your other PC sent a newer version just now' }
    return { kind: 'retry', why: plainFetchError(firstErr(p)) }
  }
  await d.run(fetchArgs(config.remote, config.branch))
  return { kind: 'sent', commit, already: false }
}

// How long the held restart waits before trying to send again: 30 s, 1, 2, then every 5 minutes.
export function shipRetryDelay(attempt: number): number {
  return [30_000, 60_000, 120_000][attempt] ?? 300_000
}

// A commit's build number, as the window's version label shows it (buildStamp.mjs: `git rev-list --count`), or null.
export async function buildNumberOf(run: GitRun, commit: string | null | undefined): Promise<number | null> {
  if (!commit || !/^[0-9a-f]{40}$/.test(commit)) return null
  const r = await run(['rev-list', '--count', commit])
  const n = Number.parseInt(line(r), 10)
  return ok(r) && Number.isSafeInteger(n) && n > 0 ? n : null
}

// The light watch: the shared copy's head as GitHub says it now (one small request), or null.
export async function remoteHeadNow(run: GitRun, remote: string, branch = SYNC_BRANCH): Promise<string | null> {
  const r = await run(['ls-remote', '--heads', remote, `refs/heads/${branch}`])
  if (r.code !== 0) return null
  const m = /^([0-9a-f]{40})\s/m.exec(r.out)
  return m ? m[1] : null
}
