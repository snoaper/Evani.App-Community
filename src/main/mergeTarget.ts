// The merge guard's look at where a helper's git step lands (mergeTargetCore.ts), with the real git: off the main thread,
// under the one git limit every merged check shares (mergedCommitCore.ts), each project's repository kept for a while.

import fs from 'node:fs'
import { ASYNC_GIT_TIMEOUT_MS, gitLimit } from './mergedCommitCore'
import { gitEnvironment, runBounded } from './boundedRunCore'
import { getState } from './store'
import { gitLandingsIn, handInsIn, type GitLanding } from './mergeGateCore'
import { placeLanding, repoOfProject, whereItLands, type GitAnswer, type ProjectRepos, type TargetDeps, type Where } from './mergeTargetCore'
import type { Project } from '../shared/types'

// Git through the shared clean environment (gitEnvironment: an inherited GIT_DIR / GIT_WORK_TREE never redirects it;
// tests/gitRunners.test.mjs), with a time limit, never a prompt. Timed out or not started: no answer (`final: false`).
export const realTargetDeps: TargetDeps = {
  git: (args, cwd) =>
    gitLimit(async (): Promise<GitAnswer> => {
      const env = { ...gitEnvironment(process.env, true), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
      const r = await runBounded('git', args, { cwd, env, timeoutMs: ASYNC_GIT_TIMEOUT_MS, maxBytes: 1 << 20 })
      if (r.error || r.timedOut || r.cancelled || r.code === null) return { code: 1, out: '', final: false }
      return { code: r.code, out: r.stdout, final: true }
    }),
  realpath: (p) => fs.promises.realpath(p),
  exists: async (p) => {
    try {
      return (await fs.promises.stat(p)).isDirectory()
    } catch {
      return false
    }
  }
}

const seen: ProjectRepos = new Map()

/**
 * Where a helper's shell step lands, when it has a git step that can move a branch or a merge-line hand-in: its own
 * project (or none of Evani.App's), another project's main branch, or unsure. Null: no such step (nothing asked of git).
 */
export async function whereStepLands(project: Project, command: string, cwd: string, deps: TargetDeps = realTargetDeps, projects: readonly Project[] = getState().projects): Promise<Where | null> {
  const landings = gitLandingsIn(command, cwd)
  const asks = handInsIn(command, cwd)
  if (!landings.length && !asks.length) return null
  const all = projects.filter((p) => !!p.path)
  const mine = await repoOfProject(project, deps, seen, Date.now())
  const helper = { project, common: typeof mine === 'object' ? mine.common : null }
  const placed = await Promise.all(landings.map((l) => placeLanding(l, all, deps, seen, helper)))
  // A hand-in belongs to the project whose worktree it runs in (else where the helper's shell is).
  const handIns = await Promise.all(asks.map(async (a) => {
    for (const dir of [a.dir, cwd]) {
      const l: GitLanding = { dir, sub: 'hand-in', command: a.command, moves: [] }
      const p = await placeLanding(l, all, deps, seen, helper)
      if (p.common) return { project: p.project, common: p.common }
    }
    return { project: null, common: null }
  }))
  return whereItLands({ id: project.id, common: helper.common }, placed, handIns)
}
