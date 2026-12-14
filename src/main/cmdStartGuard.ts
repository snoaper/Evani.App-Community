// PreToolUse hook on every orchestrator and web chat (orchestrator.ts, webChats.ts; workers and
// subagents run under the same hooks): refuses a Bash step that runs `cmd /c ... start "" ...`,
// which pops up "Windows cannot find '\\'" (rules in src/shared/cmdStartBlock.ts).
import { cmdStartDenial } from '../shared/cmdStartBlock'
import { runLowCommand } from '../shared/resourceBudget'
import { runLowPath } from './runLow'

export function cmdStartHook(input: any): object {
  if (input?.hook_event_name !== 'PreToolUse') return {}
  try {
    const reason = cmdStartDenial(String(input.tool_name ?? ''), input.tool_input, runLowCommand(runLowPath()))
    return reason ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } } : {}
  } catch {
    return {}
  }
}
