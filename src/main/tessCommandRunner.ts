// Running one of EVANI AI's commands: PowerShell (default) or cmd, in a folder, as
// the user (never elevated), with no window, no keyboard input and a time
// limit, its output captured and capped. What may run is decided before this
// (src/shared/tessCommand.ts, src/main/tessCommands.ts); this only runs it.
// No Electron here, so tests/tessCommand.test.mjs runs it in plain Node.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { killTree, toolEnv } from './appStudioDev'
import { OUTPUT_KEEP_CHARS, capOutput, cleanOutput, type CommandShell, type TessCommandResult } from '../shared/tessCommand'

export interface ShellRun {
  command: string
  shell: CommandShell
  cwd: string
  timeoutMs: number
  extraEnv?: Record<string, string> // e.g. the project's vault keys
  redact?: (text: string) => string // applied to everything it prints
}

export interface RunningCommand {
  result: Promise<TessCommandResult>
  stop: () => void
}

const systemRoot = () => process.env.SystemRoot || process.env.windir || 'C:\\Windows'

// The shells by full path, so a program in the project folder can't stand in for them.
export function shellProgram(shell: CommandShell): string {
  return shell === 'cmd'
    ? path.join(systemRoot(), 'System32', 'cmd.exe')
    : path.join(systemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

// PowerShell gets the command as one block (so quotes reach it unchanged), with
// UTF-8 output and the command's own exit code passed on.
export function powershellScript(command: string): string {
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}',
    '$global:LASTEXITCODE = 0',
    command,
    'if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }',
    'exit $LASTEXITCODE'
  ].join('\n')
}

export function shellArgs(shell: CommandShell, command: string): { file: string; args: string[]; verbatim: boolean } {
  if (shell === 'cmd') return { file: shellProgram('cmd'), args: ['/d', '/s', '/c', `"chcp 65001 >nul & ${command}"`], verbatim: true }
  const encoded = Buffer.from(powershellScript(command), 'utf16le').toString('base64')
  return {
    file: shellProgram('powershell'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
    verbatim: false
  }
}

// The user's environment, minus Evani.App's own settings, plus what keeps tools quiet and non-interactive.
export function commandEnv(): Record<string, string> {
  return toolEnv({
    NoDefaultCurrentDirectoryInExePath: '1', // cmd: never run a program from the project folder by its bare name
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    TERM: 'dumb',
    GIT_TERMINAL_PROMPT: '0', // git never waits for a password
    GCM_INTERACTIVE: 'Never', // ...nor pops up a sign-in window
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    npm_config_progress: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false'
  })
}

// Keeps the start and the end of what it prints; the middle of very long output is dropped.
class OutputBuffer {
  private head = ''
  private tail = ''
  private total = 0
  private readonly half = OUTPUT_KEEP_CHARS

  push(text: string): void {
    this.total += text.length
    if (this.head.length < this.half) {
      const room = this.half - this.head.length
      this.head += text.slice(0, room)
      text = text.slice(room)
    }
    if (text) this.tail = (this.tail + text).slice(-this.half)
  }

  text(): { text: string; truncated: boolean } {
    const all = this.head + this.tail
    const cleaned = cleanOutput(all)
    const capped = capOutput(cleaned, OUTPUT_KEEP_CHARS)
    return { text: capped.text, truncated: capped.truncated || this.total > this.half * 2 }
  }
}

export function runShellCommand(run: ShellRun): RunningCommand {
  let stop: () => void = () => {}
  const result = new Promise<TessCommandResult>((resolve) => {
    const started = Date.now()
    const done = (r: Omit<TessCommandResult, 'durationMs' | 'output' | 'truncated'>) => {
      const out = buffer.text()
      resolve({ ...r, output: run.redact ? run.redact(out.text) : out.text, truncated: out.truncated, durationMs: Date.now() - started })
    }
    const buffer = new OutputBuffer()
    try {
      if (!fs.statSync(run.cwd).isDirectory()) throw new Error('not a folder')
    } catch {
      return done({ exitCode: null, timedOut: false, stopped: false, error: `The folder ${run.cwd} doesn't exist.` })
    }
    const { file, args, verbatim } = shellArgs(run.shell, run.command)
    let timedOut = false
    let stopped = false
    let finished = false
    const child = spawn(file, args, {
      cwd: run.cwd,
      env: { ...commandEnv(), ...(run.extraEnv ?? {}) },
      windowsHide: true, // no console window, nothing takes the focus
      windowsVerbatimArguments: verbatim,
      stdio: ['ignore', 'pipe', 'pipe'] // no keyboard input: anything that asks gets nothing
    })
    const decoder = (stream: NodeJS.ReadableStream | null) => {
      stream?.setEncoding('utf8')
      stream?.on('data', (chunk: string) => buffer.push(chunk))
    }
    decoder(child.stdout)
    decoder(child.stderr)
    const timer = setTimeout(() => {
      timedOut = true
      void killTree(child.pid)
    }, run.timeoutMs)
    stop = () => {
      if (finished) return
      stopped = true
      void killTree(child.pid)
    }
    child.on('error', (e) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      done({ exitCode: null, timedOut: false, stopped: false, error: run.redact ? run.redact(e.message) : e.message })
    })
    child.on('close', (code) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      done({ exitCode: timedOut || stopped ? null : code, timedOut, stopped })
    })
  })
  return { result, stop: () => stop() }
}
