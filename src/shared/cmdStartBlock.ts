// The "Windows cannot find '\\'" popup, stopped at the source. A worker that types
//   cmd /c 'start "" /belownormal /b /wait <command>'
// in the Bash tool (Git Bash) gets the "" handed to cmd as \"\" and /belownormal, /b rewritten
// into paths, so start tries to open '\\' and Windows shows an error box. The same line is fine
// in the PowerShell tool. This is the check Evani.App runs before a Bash step starts
// (src/main/cmdStartGuard.ts): it names a `cmd /c ... start` that uses a quoted title or a
// start switch, and the refusal says what to run instead. Plain data and helpers, no imports.

// cmd /c, cmd //c, cmd.exe /k ... (Git Bash spells the switch //c too).
const CMD_RUN = /\bcmd(?:\.exe)?["']?\s+\/{1,2}[ck]\b/i
// start followed by a quote (the window title, possibly backslash-escaped) or one of start's switches.
const START_QUOTED_OR_SWITCH = /\bstart\s+(?:\\*["']|\/{1,2}(?:belownormal|abovenormal|low|normal|high|realtime|min|max|wait|b|d|i|node|separate|shared|affinity)\b)/i
// A command that goes through PowerShell keeps its quotes, so it is left alone.
const THROUGH_POWERSHELL = /\b(?:powershell|pwsh)(?:\.exe)?\b/i

// True for a Bash command that would pop the error box.
export function isBadCmdStart(command: string): boolean {
  if (!command || THROUGH_POWERSHELL.test(command)) return false
  const m = CMD_RUN.exec(command)
  if (!m) return false
  return START_QUOTED_OR_SWITCH.test(command.slice(m.index))
}

export function cmdStartDenyReason(helperCommand: string): string {
  return (
    'This step was not run and nothing was started: in the Bash tool, `cmd /c ... start "" ...` is garbled (the "" becomes \\"\\") and Windows pops up ' +
    '"Windows cannot find \'\\\\\'". To run something at below-normal priority use ' +
    `\`${helperCommand}\` (works the same in Bash and PowerShell), or run the cmd form from the PowerShell tool instead.`
  )
}

// The Bash step's refusal text, or null when the step is fine (any other tool, including PowerShell, is fine).
export function cmdStartDenial(toolName: string, toolInput: unknown, helperCommand: string): string | null {
  if (toolName !== 'Bash') return null
  const command = (toolInput as { command?: unknown } | null | undefined)?.command
  return typeof command === 'string' && isBadCmdStart(command) ? cmdStartDenyReason(helperCommand) : null
}
