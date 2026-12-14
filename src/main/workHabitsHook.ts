// Work habits hook (rules and detection in src/shared/workHabits.ts), wired in orchestrator.ts on
// PreToolUse, PostToolUse and PostToolUseFailure for the orchestrator and every worker:
//   - a Bash or PowerShell step that polls (a sleep loop, a time deadline, a long foreground sleep,
//     a followed log) is refused for everyone, with the right way in the reason;
//   - workers only (agent_id): the third run of the same slow step gets a warning, a read-only shell
//     step now and then a tip to use Grep, Glob and Read, and every ~10 minutes (or after a step over
//     2 minutes) a clock line: elapsed time, time in tools, slowest steps so far.
// Each worker run's step times stay in memory (the habit book), for the next QQloop round's brief and
// the reviewer's input (roundTiming, qqLoopControl.ts) and for handovers (runTiming, addinHooks.ts).
// Never throws: a failure here lets the step run as asked.
// The same step timing feeds "Where time goes" (timeSplit.ts) for the orchestrator and every worker,
// QQloop reviews included (there they count as waiting in Evani.App); a refused step (PermissionDenied)
// ends its timing there too.
import { createHabitBook, isShellTool, pollLoopDenial, READ_NUDGE, shellReadOnly, type StepTime } from '../shared/workHabits'
import { timeStep } from './timeSplit'
import { ignoredFolderHint } from './searchSkipsCore'
import { earlySwitchOn } from './earlySwitches'
import { bibleDetailFor } from './bibleDetails'

const book = createHabitBook({ now: () => Date.now() })
const UNTIMED = /__request_review$/

const context = (hookEventName: string, text: string | null): object => (text ? { hookSpecificOutput: { hookEventName, additionalContext: text } } : {})

export function workHabitsHook(input: any, projectId?: string): object {
  try {
    const event = String(input?.hook_event_name ?? '')
    const tool = String(input?.tool_name ?? '')
    const agentId = typeof input?.agent_id === 'string' && input.agent_id ? input.agent_id : null
    const toolUseId = String(input?.tool_use_id ?? '')
    if (event === 'PostToolUse' || event === 'PostToolUseFailure' || event === 'PermissionDenied') timeStep('post', projectId, input)
    if (event === 'PreToolUse') {
      const reason = pollLoopDenial(tool, input?.tool_input, 'claude')
      if (reason) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
      timeStep('pre', projectId, input)
      // Glob skips git-ignored folders (N2): a pattern into one gets how to look inside (everyone).
      const searchHint = earlySwitchOn('tools.searchSkips') ? ignoredFolderHint(tool, input?.tool_input) : null
      // The Evani Bible's details just in time (bible/details.ts): a rule's full words the first time a step needs them.
      const hint = [searchHint, bibleDetailFor(projectId, input)].filter(Boolean).join('\n') || null
      // A QQloop review is the reviewer's time, not the builder's step: kept out of its timings.
      if (!agentId || UNTIMED.test(tool)) return context('PreToolUse', hint)
      const notes: string[] = hint ? [hint] : []
      const warn = book.pre(agentId, toolUseId, tool, input?.tool_input)
      if (warn) notes.push(warn)
      if (isShellTool(tool) && shellReadOnly(String(input?.tool_input?.command ?? '')) && book.readNudge(agentId)) notes.push(READ_NUDGE)
      return context('PreToolUse', notes.join('\n') || null)
    }
    if ((event === 'PostToolUse' || event === 'PostToolUseFailure') && agentId) {
      const background = !!input?.tool_response?.backgroundTaskId || input?.tool_input?.run_in_background === true
      const clock = book.post(agentId, toolUseId, { background })
      return context(event, clock)
    }
    return {}
  } catch {
    return {}
  }
}

// This QQloop round's slowest steps for a worker; the next round starts counting from here.
export function roundTiming(agentId: string, n = 3): StepTime[] {
  try {
    return book.takeRound(agentId, n)
  } catch {
    return []
  }
}

// A worker run's slowest steps so far (a handover's fresh worker is told).
export function runTiming(agentId: string, n = 3): StepTime[] {
  try {
    return book.slowest(agentId, n)
  } catch {
    return []
  }
}

// How long a worker run has gone and spent in tools (for tests and the clock).
export function runStats(agentId: string): ReturnType<typeof book.stats> {
  return book.stats(agentId)
}
