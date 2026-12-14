// Visual review: the helper's own steps, read from its transcript, so only its own changes can make its pictures old
// (qqOwnChangesCore.ts says what counts). A Claude helper's, read within OWN_STEPS_MS. None (a Codex helper, the
// orchestrator, no transcript, too slow): each file's save time stands for the work's last change, as before.

import type { AgentRun, Project } from '../shared/types'
import type { QQBuilder } from './qqLoopCore'
import { ownStepsFrom, type QQOwnSteps } from './qqOwnChangesCore'
import { scanAgentTranscript } from './transcript'
import { shellWrites } from './threadReview'

const OWN_STEPS_MS = 20_000

export async function qqOwnSteps(project: Project, run: AgentRun | undefined, builder: QQBuilder): Promise<QQOwnSteps | undefined> {
  if (!run || builder.engine !== 'claude' || run.codexModel || run.codexThreadId) return undefined
  let timer: NodeJS.Timeout | undefined
  try {
    const scan = await Promise.race([
      scanAgentTranscript(project, run.id, undefined, run).catch(() => null),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), OWN_STEPS_MS) })
    ])
    return scan?.tools.length ? ownStepsFrom(scan.tools, { cwd: builder.cwd || project.path, shellWrites }) : undefined
  } catch {
    return undefined
  } finally {
    if (timer) clearTimeout(timer)
  }
}
