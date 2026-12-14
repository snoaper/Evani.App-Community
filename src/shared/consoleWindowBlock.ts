// A step that would open a console window on the owner's screen (SAFE-16). On 1 Nov 2026 three empty windows sat on
// his screen: Broadside3D's two scheduled tasks ran `powershell.exe -WindowStyle Hidden ...` (Task Scheduler starts it
// visibly and PowerShell's own switch hides too late, so Windows Terminal, the default console, shows a tab), and an
// Evani.Dev script started its server with a WMI Win32_Process.Create that asked for no hidden start. Measured the same
// day (no new Windows Terminal tab): a start that asks to be hidden at its start stays hidden: Node windowsHide, WMI
// ShowWindow 0 or CreateFlags 8, conhost.exe --headless. This is the check Evani.App runs before a Bash, PowerShell or
// Monitor step (with the browser check, src/main/browserLaunchGuard.ts): a scheduled task, WMI start or
// Start-Process / start of a console program must be hidden; scripts the step runs get the same light look.
// Plain data and helpers, no imports beyond the browser check's command splitting.
import { scriptRuns, type ScriptKind } from './appKillBlock'
import { leadWord, withoutHereText, words } from './browserLaunchBlock'

export type ConsoleWindowProblem = 'start-visible' | 'wmi-visible' | 'task-visible'

export interface ConsoleWindowDenial {
  problem: ConsoleWindowProblem
  detail: string
}

// Programs that are console programs (they get a console window when started on their own).
const CONSOLE_NAME = /^(?:powershell|pwsh|cmd|node|nodejs|python[0-9.]*|pythonw?|py|bash|sh|npm|npx|pnpm|yarn|deno|bun|cargo|java|ruby|perl|php|wsl|ping|timeout|git)(?:\.exe)?$/i
const CONSOLE_FILE = /\.(?:bat|cmd|ps1|py|js|mjs|cjs|sh)$/i

/** Whether a program word (a name or a path, maybe quoted) is a console program. Variables can't be judged: false. */
export function isConsoleProgram(program: string): boolean {
  const p = program.trim().replace(/^["'`]+|["'`]+$/g, '').replace(/\\"/g, '')
  if (!p || /[$%]/.test(p)) return false
  const base = p.replace(/^.*[\\/]/, '')
  if (/^pythonw(?:\.exe)?$/i.test(base)) return false // the windowless Python
  return CONSOLE_NAME.test(base) || CONSOLE_FILE.test(base)
}

const isConhost = (program: string) => /(?:^|[\\/"'])conhost(?:\.exe)?["']?$/i.test(program.trim().replace(/^["']|["']$/g, '')) || /^conhost(?:\.exe)?$/i.test(program.trim())
// `conhost.exe --headless <program>`: the program gets a console with no window.
const HEADLESS_CONHOST = /conhost(?:\.exe)?["']?\s+["']?--headless\b/i
// A start asked to be hidden: Start-Process -WindowStyle Hidden or -NoNewWindow, cmd start /b.
const HIDDEN_START = /-WindowStyle\s+["']?Hidden\b|-W\s+["']?Hidden\b|-NoNewWindow\b|(?:^|\s)\/b(?=\s|$)/i
// A WMI process start, in any of its spellings (the class and the method in either order).
const WMI_CREATE = /Invoke-(?:Cim|Wmi)Method\b(?=[^\n|]*\bWin32_Process\b)(?=[^\n|]*\bCreate\b)|\[wmiclass\][^\n|]*?Win32_Process[^\n|]*?\.Create\s*\(|\bwmic(?:\.exe)?\s+process\s+call\s+create\b/i
// ...asked to be hidden: a Win32_ProcessStartup with ShowWindow (0) or CreateFlags (8, DETACHED_PROCESS), or through headless conhost.
const WMI_HIDDEN = /\bShowWindow\b|\bCreateFlags\b/i

const STARTERS = /^(?:start|start-process|saps)$/i
// Start-Process switches that take a value (skipped to find what it starts).
const VALUE_SWITCHES = /^-(?:WindowStyle|W|WorkingDirectory|Verb|RedirectStandard\w+|Credential|ArgumentList|Args)$/i
// First words of commands that only mention these (look them up, print them, search for them).
const ONLY_MENTIONS =
  /^(?:echo|printf|write-output|write-host|grep|egrep|rg|findstr|select-string|sls|cat|type|head|tail|less|more|sed|awk|git|get-scheduledtask|get-scheduledtaskinfo|unregister-scheduledtask|disable-scheduledtask|get-ciminstance|get-wmiobject|get-process|stop-process|taskkill|tasklist)$/i

// What a start command starts: its first word that isn't a switch, a window title or a switch's value.
function startTarget(w: string[], at: number): string {
  for (let i = at + 1; i < w.length; i++) {
    const x = w[i]
    if (!x) continue // cmd start's "" title
    if (/^-FilePath$/i.test(x)) return w[i + 1] ?? ''
    if (VALUE_SWITCHES.test(x)) { i++; continue }
    if (/^-/.test(x) || /^\/{1,2}[A-Za-z]+$/.test(x)) continue
    return x
  }
  return ''
}

// The first program word of a scheduled task's command (schtasks /tr "<this>", <Command><this></Command>).
function firstProgram(value: string): string {
  const v = value.trim().replace(/\\"/g, '"')
  const m = /^"([^"]*)"|^'([^']*)'|^(\S+)/.exec(v)
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : ''
}

// A scheduled task whose action runs a console program directly (not through conhost --headless), in one piece of text.
function taskProblem(text: string): ConsoleWindowDenial | null {
  for (const m of text.matchAll(/New-ScheduledTaskAction\b[^\n|]*?-Execute\s+(?:"([^"]*)"|'([^']*)'|([^\s;)]+))/gi)) {
    const program = m[1] ?? m[2] ?? m[3] ?? ''
    if (!isConhost(program) && isConsoleProgram(program)) return { problem: 'task-visible', detail: program }
  }
  for (const m of text.matchAll(/\bschtasks(?:\.exe)?\b[^\n|]*?\/create\b[^\n|]*?\/tr\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+))/gi)) {
    const value = m[1] ?? m[2] ?? m[3] ?? ''
    if (HEADLESS_CONHOST.test(value)) continue
    const program = firstProgram(value)
    if (isConsoleProgram(program)) return { problem: 'task-visible', detail: program }
  }
  // Task Scheduler XML only (its <Exec> action); a Windows Sandbox .wsb's <LogonCommand> runs inside the sandbox.
  if (!/<Exec>/i.test(text)) return null
  for (const m of text.matchAll(/<Command>\s*([^<]+?)\s*<\/Command>/gi)) {
    const program = firstProgram(m[1])
    if (!isConhost(program) && isConsoleProgram(program)) return { problem: 'task-visible', detail: program }
  }
  return null
}

function wmiProblem(text: string): ConsoleWindowDenial | null {
  const m = WMI_CREATE.exec(text)
  if (!m) return null
  if (WMI_HIDDEN.test(text) || HEADLESS_CONHOST.test(text)) return null
  return { problem: 'wmi-visible', detail: m[0].replace(/\s+/g, ' ').slice(0, 80) }
}

// A Start-Process / start of a console program with no hidden start, in one command segment.
function startProblem(segment: string): ConsoleWindowDenial | null {
  const w = words(segment)
  const { lead, at } = leadWord(w)
  if (!STARTERS.test(lead)) return null
  if (HIDDEN_START.test(segment) || HEADLESS_CONHOST.test(segment)) return null
  const target = startTarget(w, at)
  return target && isConsoleProgram(target) ? { problem: 'start-visible', detail: target } : null
}

/** The problem with a command's console starts, or null when it opens no console window. */
export function consoleWindowReason(command: string): ConsoleWindowDenial | null {
  if (!command) return null
  const text = withoutHereText(command)
  const segments = text.split(/\r?\n|&&|\|\||[;|]/).map((s) => s.trim()).filter(Boolean)
  // Commands that only look these up or print them are not starts.
  const real = text
    .split(/\r?\n/)
    .filter((line) => !ONLY_MENTIONS.test(leadWord(words(line.trim())).lead))
    .join('\n')
  const task = taskProblem(real)
  if (task) return task
  const wmi = wmiProblem(real)
  if (wmi) return wmi
  for (const s of segments) {
    if (ONLY_MENTIONS.test(leadWord(words(s)).lead)) continue
    const r = startProblem(s)
    if (r) return r
  }
  return null
}

/** A script's text, as its kind: a shell script as commands; program code by a light look at the same starts in its strings. */
export function scriptConsoleWindowReason(text: string, kind: ScriptKind): ConsoleWindowDenial | null {
  if (kind === 'shell') {
    const lines = text.split(/\r?\n/).filter((l) => !/^\s*(?:#|rem\b|::)/i.test(l))
    return consoleWindowReason(lines.join('\n'))
  }
  const code = text.replace(/^\s*(?:\/\/|#).*$/gm, '')
  // A node:test unit test holds sample commands as fixture text (tests/consoleWindowBlock.test.mjs itself).
  if (/(?:\bfrom\s*|\brequire\s*\(\s*)["']node:test["']/.test(code)) return null
  const task = taskProblem(code)
  if (task) return task
  const wmi = wmiProblem(code)
  if (wmi) return wmi
  for (const m of code.matchAll(/\bStart-Process\b[^\n'"`]*(?:["'][^\n]*)?/gi)) {
    const r = startProblem(m[0].replace(/["'`][;,)\]]*\s*$/, ''))
    if (r) return r
  }
  return null
}

export function consoleWindowMessage(d: ConsoleWindowDenial): string {
  const lead = 'This step was not run: '
  const why = "It would open a console window on the owner's screen (Windows Terminal shows every console program that isn't hidden at its start; SAFE-16)."
  if (d.problem === 'task-visible')
    return `${lead}it makes a scheduled task that runs ${d.detail} directly. ${why} Task Scheduler starts it visibly, and PowerShell's -WindowStyle Hidden acts too late. Run it through headless conhost instead: New-ScheduledTaskAction -Execute conhost.exe -Argument '--headless ${d.detail} <its arguments>' (or schtasks /tr "conhost.exe --headless ${d.detail} ...").`
  if (d.problem === 'wmi-visible')
    return `${lead}it starts a process with WMI (${d.detail}) without a hidden start. ${why} Pass a startup that hides it: $si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }, then ProcessStartupInformation = $si in the Create arguments (or CreateFlags = [uint32]8 for no console at all).`
  return `${lead}it starts ${d.detail} in a window of its own. ${why} Hide it at the start: Start-Process ... -WindowStyle Hidden (or -NoNewWindow), or cmd's start /b; from Node, spawn with windowsHide: true.`
}

/** Why a Bash, PowerShell or Monitor step is refused for opening a console window, or null. */
export function consoleWindowDenial(toolName: string, toolInput: unknown, readScript?: (file: string) => string | null): string | null {
  if (toolName !== 'Bash' && toolName !== 'PowerShell' && toolName !== 'Monitor') return null
  const command = (toolInput as { command?: unknown } | null | undefined)?.command
  if (typeof command !== 'string') return null
  const d = consoleWindowReason(command)
  if (d) return consoleWindowMessage(d)
  if (!readScript) return null
  for (const s of scriptRuns(command)) {
    const text = readScript(s.file)
    const r = text ? scriptConsoleWindowReason(text, s.kind) : null
    if (r) return consoleWindowMessage(r).replace(/^This step was not run: /, `This step was not run: the script it runs (${s.file}) has a start where `)
  }
  return null
}
