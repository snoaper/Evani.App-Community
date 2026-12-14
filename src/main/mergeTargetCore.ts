// Where a helper's git step really lands: the repository and branch it moves, and the project whose main branch that is.
// The merge guard (addinHooks.ts mergeStep) judged every merge through the helper's own project: its main branch's name,
// its folder, its merge line. On 9 Dec 2026 at 14:31 a helper of another project (EVANI AI, "Disk clean-up review
// request") ran a plain `git merge feat/disk-ok-review` in Evani.App's own folder; Evani.App's main branch is not called
// what EVANI AI's is, so the guard read it as "not into the main branch" and let it through: no gate, no merge line, no
// check of the combined result (commit 4f1b04992). Now the guard first asks git which repository each step moves (cd,
// Set-Location, git -C, GIT_DIR / GIT_WORK_TREE, --git-dir / --work-tree, a worktree of it, a junction or link, any spelling
// or letter case of its path, a push to `.`, a folder or a remote that is one), and judges the step by the project whose
// main branch it moves.
//
//   repoAt        the repository (its common git folder, links resolved) and the branch checked out at a folder
//   placeLanding  one step (mergeGateCore.ts gitLandingsIn): the project it lands in and whether it moves that project's
//                 main branch
//   whereItLands  the whole command: the helper's own project (as before), another project's main branch, or unsure
//                 (git did not answer, a folder the shell fills in from what Evani.App can't see, two projects at once)
//
// Pure apart from what it is given (git, realpath, exists): tests/crossProjectMerge.test.mjs drives it with real throwaway
// repositories; addinHooks.ts gives it the real git under the shared limit.

import path from 'node:path'
import { fromPosix, type GitLanding } from './mergeGateCore'

export interface GitAnswer { code: number; out: string; final: boolean }
export interface TargetDeps {
  git: (args: string[], cwd: string) => Promise<GitAnswer>
  realpath: (p: string) => Promise<string> // resolves junctions and links; throws when the folder is missing
  exists: (p: string) => Promise<boolean>
  platform?: string
}
export interface ProjectRef { id: string; name: string; path: string }

// A path as one spelling: links and junctions resolved, `/c/…` read as `C:\…`, no trailing separator, letter case
// ignored on Windows.
export async function canonical(p: string, deps: TargetDeps): Promise<string> {
  let full = path.resolve(fromPosix(p))
  try {
    full = await deps.realpath(full)
  } catch {
    // Not there (yet): as written.
  }
  full = full.replace(/[\\/]+$/, '') || full
  return (deps.platform ?? process.platform) === 'win32' ? full.toLowerCase().replace(/\//g, '\\') : full
}

export type RepoAt = { common: string; branch: string | null } | 'missing' | 'none' | 'unknown'

/** The repository at a folder (its common git folder, the same for all its worktrees) and the branch checked out there. */
export async function repoAt(folder: string, o: { gitDir?: string; workTree?: string }, deps: TargetDeps): Promise<RepoAt> {
  const cwd = path.resolve(fromPosix(folder))
  if (!(await deps.exists(cwd))) return 'missing'
  const pre = [...(o.gitDir ? ['--git-dir', o.gitDir] : []), ...(o.workTree ? ['--work-tree', o.workTree] : [])]
  // One git call for both (a busy PC makes every call count): the common folder, then HEAD's full name.
  const r = await deps.git([...pre, 'rev-parse', '--git-common-dir', '--symbolic-full-name', 'HEAD'], cwd)
  if (!r.final) return 'unknown'
  const [dirLine, headLine] = r.out.split('\n').map((x) => x.trim())
  if (!dirLine) return 'none'
  let branch: string | null = r.code === 0 && headLine?.startsWith('refs/heads/') ? headLine.slice('refs/heads/'.length) : null
  if (r.code !== 0) {
    // A branch with no commit yet (HEAD names nothing): asked by its name instead.
    const b = await deps.git([...pre, 'symbolic-ref', '-q', '--short', 'HEAD'], cwd)
    if (!b.final) return 'unknown'
    branch = b.code === 0 && b.out.trim() ? b.out.trim() : null
  }
  return { common: await canonical(path.resolve(cwd, dirLine), deps), branch }
}

/** Each project's repository (its common git folder): it never changes for a folder, so it is kept (the caller's map,
 *  with its own time limit). Its main working branch is asked afresh each time (projectOfRepo). */
export type ProjectRepos = Map<string, { at: number; repo: Promise<RepoAt> }>
export const KEEP_REPO_MS = 10 * 60_000
export const repoOfProject = (p: ProjectRef, deps: TargetDeps, seen: ProjectRepos, now: number): Promise<RepoAt> => {
  const hit = seen.get(p.id)
  if (hit && now - hit.at < KEEP_REPO_MS) return hit.repo
  const repo = p.path ? repoAt(p.path, {}, deps) : Promise.resolve('none' as const)
  seen.set(p.id, { at: now, repo })
  // An answer that was no answer (git busy) is not kept.
  void repo.then((r) => { if (r === 'unknown' && seen.get(p.id)?.repo === repo) seen.delete(p.id) })
  return repo
}

/** The project a repository belongs to (the one whose folder is that repository's main checkout first, else any), and its
 *  main working branch: the branch checked out in its folder now. */
export async function projectOfRepo(common: string, projects: readonly ProjectRef[], deps: TargetDeps, seen: ProjectRepos, now = Date.now()): Promise<{ project: ProjectRef; main: string | null } | null> {
  const found: { project: ProjectRef; home: boolean }[] = []
  await Promise.all(projects.map(async (p) => {
    const r = await repoOfProject(p, deps, seen, now)
    if (typeof r !== 'object' || r.common !== common) return
    found.push({ project: p, home: (await canonical(path.join(p.path, '.git'), deps)) === common })
  }))
  found.sort((a, b) => Number(b.home) - Number(a.home) || projects.indexOf(a.project) - projects.indexOf(b.project))
  if (!found.length) return null
  const fresh = await repoAt(found[0].project.path, {}, deps)
  return { project: found[0].project, main: typeof fresh === 'object' ? fresh.branch : null }
}

// A push destination or remote address that is a folder on this PC (never https, ssh or `host:path`).
const LOCAL = /^(?:file:\/\/|[a-z]:[\\/]|[\\/]|\.{1,2}(?:[\\/]|$)|~[\\/])/i
const fileUrl = (u: string): string => u.replace(/^file:\/\/\/?(?=[a-z]:)/i, '').replace(/^file:\/\//i, '')

export interface Placed {
  landing: GitLanding
  project: ProjectRef | null // the project it lands in (null: none of Evani.App's projects)
  common: string | null // that repository's common git folder
  main: string | null // that project's main working branch
  onMain: boolean // it moves that main branch (or what it moves can't be told)
  unsure?: string // why Evani.App can't tell where it lands
}

/** One step: which repository's branch it moves, the project that is, and whether it is that project's main branch. */
export async function placeLanding(l: GitLanding, projects: readonly ProjectRef[], deps: TargetDeps, seen: ProjectRepos, helper?: { project: ProjectRef; common: string | null }): Promise<Placed> {
  const none = (unsure?: string): Placed => ({ landing: l, project: null, common: null, main: null, onMain: false, ...(unsure ? { unsure } : {}) })
  const here = { ...(l.gitDir ? { gitDir: l.gitDir } : {}), ...(l.workTree ? { workTree: l.workTree } : {}) }
  let folder = l.dir
  let opts: { gitDir?: string; workTree?: string } = here
  let moves = l.moves
  if (l.into !== undefined) {
    // A push moves branches of its destination: `.`, a folder, or a remote whose address is one.
    let dest = l.into
    if (dest === '?') {
      // `git push` with no destination: where this branch pushes (`@{push}` → remote/branch), else origin.
      const at = await repoAt(folder, here, deps)
      if (at === 'unknown') return none('git did not answer')
      const p = typeof at === 'object' ? await deps.git([...(l.gitDir ? ['--git-dir', l.gitDir] : []), 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{push}'], path.resolve(fromPosix(folder))) : null
      const m = p && p.final && p.code === 0 ? /^([^/]+)\/(.+)$/.exec(p.out.trim()) : null
      dest = m ? m[1] : 'origin'
      if (m && moves.length === 1 && moves[0] === '?') moves = [m[2]]
    }
    if (dest !== '.') {
      let address = dest
      if (!LOCAL.test(dest)) {
        const u = await deps.git([...(l.gitDir ? ['--git-dir', l.gitDir] : []), 'config', '--get', `remote.${dest}.url`], path.resolve(fromPosix(folder)))
        if (!u.final) return none('git did not answer')
        // No such remote: git takes the word as a folder (`git push ../app feat:main`, `git push app …`).
        address = u.code === 0 && u.out.trim() ? u.out.trim() : dest
      }
      if (!LOCAL.test(address) && !(address === dest && !/[:@]/.test(address))) return none() // a server, not this PC
      folder = path.resolve(path.resolve(fromPosix(l.dir)), fromPosix(fileUrl(address)))
      opts = {}
    }
  }
  const at = await repoAt(folder, opts, deps)
  if (at === 'unknown') return none('git did not answer')
  if (at === 'missing' || at === 'none') return l.unsure ? none('its folder is filled in by the shell from something Evani.App can’t see') : none()
  // The helper's own repository (the usual case: a commit in its own worktree) needs no look through every project.
  const owner = helper?.common && helper.common === at.common
    ? { project: helper.project, main: await (async () => { const r = await repoAt(helper.project.path, {}, deps); return typeof r === 'object' ? r.branch : null })() }
    : await projectOfRepo(at.common, projects, deps, seen)
  if (!owner) return { ...none(), common: at.common }
  const names = moves === 'head' ? (at.branch ? [at.branch] : []) : moves
  // What it moves is not known ('?'), every branch ('*'), or the main branch's name can't be read: counted as the main branch.
  const onMain = names.some((n) => n === '?' || n === '*' || (owner.main ? n === owner.main : true))
  return { landing: l, project: owner.project, common: at.common, main: owner.main, onMain }
}

export type Where =
  | { kind: 'own' }
  | { kind: 'unsure'; why: string }
  | { kind: 'other'; project: ProjectRef; main: string | null; onMain: Placed[]; handIn: boolean }

/**
 * The whole command: own (only the helper's own project, or no project of Evani.App's: judged as before), other (it
 * moves another project's main branch, or hands in from one of that project's worktrees), or unsure (refused: Evani.App
 * can't tell where it lands, or it lands in two projects at once).
 */
export function whereItLands(helper: { id: string; common: string | null }, placed: readonly Placed[], handIns: readonly { project: ProjectRef | null; common: string | null }[]): Where {
  const doubt = placed.find((p) => p.unsure)
  const own = (p: { project: ProjectRef | null; common: string | null }) => !p.project || p.project.id === helper.id || (!!helper.common && p.common === helper.common)
  const others = [...placed.filter((p) => !own(p) && p.onMain), ...handIns.filter((h) => !own(h))]
  if (doubt && doubt.landing.sub !== 'commit' && doubt.landing.sub !== 'revert') return { kind: 'unsure', why: doubt.unsure! }
  if (doubt && others.length) return { kind: 'unsure', why: doubt.unsure! }
  if (!others.length) return { kind: 'own' }
  const ids = new Set(others.map((o) => o.project!.id))
  if (ids.size > 1) return { kind: 'unsure', why: 'it lands in more than one project at once' }
  // A merge into the helper's own main branch in the same step would be judged against the other project's: one at a time.
  if (placed.some((p) => own(p) && p.project && p.onMain && p.landing.merge)) return { kind: 'unsure', why: 'it merges into two projects’ main branches at once' }
  const project = others[0].project!
  const onMain = placed.filter((p) => p.project?.id === project.id && p.onMain)
  return { kind: 'other', project, main: onMain[0]?.main ?? null, onMain, handIn: handIns.some((h) => h.project?.id === project.id) }
}

// What only the line moves: everything but a plain `git merge` of one branch (the line takes that) and the hand-in.
// Commits and reverts make the helper's own new commits; in a project with no line its own helpers make them on its main
// branch too, so there they go as for that project's helpers.
export const MAKES_OWN_COMMITS = new Set(['commit', 'revert'])
