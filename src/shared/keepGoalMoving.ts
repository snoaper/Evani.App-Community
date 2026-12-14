// "Keep the goal moving": the orchestrator's standing permission to unblock stuck work itself
// (docs/keep-goal-moving.md). The words every orchestrator is given (src/main/orchestrator.ts), and
// the Settings switch "Let the orchestrator fix stuck work itself" (on unless turned off). With the
// switch off, the prompt and the delegation guard are exactly as before. The decision of which
// direct steps are allowed lives in src/main/stuckWorkCore.ts. Pure: tests load it in Node.

import type { Settings } from './types'

export const STUCK_WORK_SETTING_LABEL = 'Let the orchestrator fix stuck work itself'

// On unless the user turned it off.
export const stuckWorkOn = (settings: Pick<Settings, 'orchestratorFixesStuck'> | null | undefined): boolean => settings?.orchestratorFixesStuck !== false

// "Check threads regularly" (on unless turned off) and its interval in minutes (10/20/30/60, default 20).
export const THREAD_CHECK_MINUTES = [10, 20, 30, 60] as const
export function threadChecksOf(settings: Pick<Settings, 'threadChecks' | 'threadCheckMinutes'> | null | undefined): { on: boolean; minutes: number } {
  const m = settings?.threadCheckMinutes
  return { on: settings?.threadChecks !== false, minutes: (THREAD_CHECK_MINUTES as readonly number[]).includes(m ?? -1) ? m! : 20 }
}

// The thread tools the orchestrator may call directly, on any thread at any time (orchestratorExecutionCore.ts; each tool
// refuses only what it can't do). stuckWorkCore.ts still names a thread's stuck reason for its audit and checks.
import { STUCK_WORK_TOOLS } from './bible/names' // words: the Evani Bible
export { STUCK_WORK_TOOLS }

// Always in the orchestrator's rules: its authority over worker threads. It grants no new tool:
// code, commands and builds still go to workers (orchestratorExecutionCore.ts enforces that).
import { ORCHESTRATOR_AUTHORITY_NOTE } from './bible/orchestration' // words: the Evani Bible
export { ORCHESTRATOR_AUTHORITY_NOTE }

// The "Keep the goal moving" section (the user's approved wording, as a rule). `memoryDir`: the
// orchestrator's own memory folder, where it may save a short lesson.
// `record`: Stage 5 S2, the job record draws every view (jobs.readers on): "a job is done when its record says Done"
// (CHAT-023), with the record's state words; a job that only waits is never stuck.
// `direct`: Stage 6 T5 (tools.orchestratorDirect on): the thread tools are the orchestrator's at any time (each refuses only
// what it really can't do, reading the job record), and its memory folder is its own in full.
import { keepGoalMovingNote } from './bible/orchestration' // words: the Evani Bible
export { keepGoalMovingNote }
