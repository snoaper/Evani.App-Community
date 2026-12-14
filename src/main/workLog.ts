// Finding and reading a worker's work log, whichever AI it ran on (the reading itself: workLogCore.ts).
//   - Claude Code: its transcript (transcript.ts runTranscriptFile), as it always was;
//   - OpenAI (Codex): its rollout in the sign-in's CODEX_HOME (codexTranscriptCore.ts findCodexRollout),
//     found the way the time reader finds it (timeSplitWire.ts);
//   - another AI: no log Evani.App can read, said in plain words.
// The delivery checks (threadRepair.ts) and the tidy-up (threadTidy.ts) use this one lookup.

import fs from 'node:fs'
import type { AgentRun, Project } from '../shared/types'
import { codexThreadFor, findCodexRolloutSoon, transcriptSourceFor } from './codexTranscriptCore'
import { readLastWords } from './pausedWorkersCore'
import { listProviderAccounts } from './providerAccounts'
import { runTranscriptFileSoon } from './transcript'
import { readWorkLog, type WorkLog } from './workLogCore'

// Where this worker's Codex record is (null: none found), for a run that ran on the OpenAI account at `home`.
const codexFileFor = (project: Project, run: AgentRun, home: string) =>
  findCodexRolloutSoon({ home, startedAt: run.startedAt, projectPath: project.path, task: run.task, threadId: run.codexThreadId ?? codexThreadFor(run.id) })

export function workLogFor(project: Project, run: AgentRun): Promise<WorkLog> {
  return readWorkLog(transcriptSourceFor(run, listProviderAccounts()), {
    claudeFile: async () => (await runTranscriptFileSoon(project, run))?.file ?? null,
    codexFile: (home) => codexFileFor(project, run, home),
    readText: async (file, max) => {
      if (max !== undefined && (await fs.promises.stat(file)).size > max) throw new Error('work log too big')
      return fs.promises.readFile(file, 'utf8')
    },
    claudeLastWords: readLastWords
  })
}

// Whether the worker's log is there at all (the tidy-up: a finished worker with no record is "gone").
export async function workLogKnown(project: Project, run: AgentRun): Promise<boolean> {
  const source = transcriptSourceFor(run, listProviderAccounts())
  if (source.provider === 'codex') {
    if (!source.home) throw new Error('The transcript account is unavailable')
    return !!(await codexFileFor(project, run, source.home))
  }
  return !!(await runTranscriptFileSoon(project, run, true))
}
