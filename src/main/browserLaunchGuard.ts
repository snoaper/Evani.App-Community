// PreToolUse hook on every orchestrator and web chat (orchestrator.ts, webChats.ts; workers and
// subagents run under the same hooks): refuses a Bash, PowerShell or Monitor step that would show
// a browser window or box to the user: Chrome or Edge started without --headless or --mute-audio,
// with a relative or the user's own profile folder, or a web address opened in the user's browser.
// Also looks inside a script file the step runs (rules and the story in src/shared/browserLaunchBlock.ts).
// The same hook refuses a step that would open a console window (SAFE-16, src/shared/consoleWindowBlock.ts): a scheduled
// task, WMI start or Start-Process / start of a console program that isn't hidden at its start.
import { browserLaunchDenial } from '../shared/browserLaunchBlock'
import { consoleWindowDenial } from '../shared/consoleWindowBlock'
import { scriptReader } from './appKillGuard'

export function browserLaunchHook(input: any): object {
  if (input?.hook_event_name !== 'PreToolUse') return {}
  try {
    const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : undefined
    const read = scriptReader(cwd)
    const tool = String(input.tool_name ?? '')
    const reason = browserLaunchDenial(tool, input.tool_input, read) ?? consoleWindowDenial(tool, input.tool_input, read)
    return reason ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } } : {}
  } catch {
    return {}
  }
}
