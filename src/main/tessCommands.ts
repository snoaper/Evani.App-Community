// EVANI AI's commands, the main-process side (see src/shared/tessCommand.ts for the
// rules and src/main/tessCommandRunner.ts for running one):
//
//   commandContext    Evani.App's own folder, data folder and processes, so the
//                     check refuses anything that would touch them
//   prepareCommand    a command waiting for you to press Run: kept here (the
//                     window only gets a token), for 15 minutes
//   executeCommand    checks the settings and the command once more, runs it,
//                     and adds it to the history. Something normally never run
//                     goes ahead only when you asked for it in your own words
//                     and clicked Run (the override is kept here, never sent by the window)
//   stopCommands      Stop on EVANI AI's card: ends any command she's running
//   the history       every command she ran (and refused): time, folder,
//                     command, tier, exit code, in userData/tess-commands.json,
//                     shown in Settings > Voice

import { app, shell } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeFileAtomicSync } from './atomicWriteCore'
import {
  addCommandLog,
  classifyCommand,
  mayRun,
  outcomeOf,
  type CommandContext,
  type CommandShell,
  type CommandVerdict,
  type TessCommandLogEntry,
  type TessCommandRequest,
  type TessCommandResult
} from '../shared/tessCommand'
import { voiceSettings } from '../shared/voice'
import { runShellCommand, type RunningCommand } from './tessCommandRunner'
import { getState } from './store'
import { projectKeyEnv } from './keyVault'
import { redactSecrets } from './secretRedact'
import { dataFolderPaths } from '../../scripts/dataFolder.mjs'
import { appExe } from './appExe'

// ---- What the check must protect ----

// Evani.App's own folder: this repo when it runs from source, else where it's installed.
function vibedeckRoot(): string {
  return app.isPackaged ? path.dirname(appExe()) : app.getAppPath()
}

function vibedeckPids(): number[] {
  const pids = new Set<number>([process.pid])
  try {
    for (const m of app.getAppMetrics()) pids.add(m.pid)
  } catch {
    // Not ready yet: the main process is enough.
  }
  return [...pids]
}

export function commandContext(shellName: CommandShell, cwd: string): CommandContext {
  return {
    shell: shellName,
    cwd,
    vibedeckRoot: vibedeckRoot(),
    // The data folder, and both names of the standard one (the old one links to the new).
    protectedPaths: [...new Set([app.getPath('userData'), ...Object.values(dataFolderPaths(app.getPath('appData')))])],
    protectedPids: vibedeckPids(),
    home: os.homedir()
  }
}

// Is EVANI AI allowed to run commands at all (Settings > Voice)?
export function commandSettings(): { enabled: boolean; askAlways: boolean } {
  const s = voiceSettings(getState().settings)
  return { enabled: s.agent && s.commands, askAlways: s.commandsAsk }
}

// ---- Waiting for Run ----

const PENDING_MS = 15 * 60_000
const pending = new Map<string, { req: TessCommandRequest; at: number }>()

export function prepareCommand(req: TessCommandRequest): string {
  const now = Date.now()
  for (const [token, p] of pending) if (now - p.at > PENDING_MS) pending.delete(token)
  const token = crypto.randomUUID()
  pending.set(token, { req, at: now })
  return token
}

// The command behind a token, once (a second Run does nothing).
export function takePrepared(token: string): TessCommandRequest {
  const p = pending.get(String(token))
  pending.delete(String(token))
  if (!p || Date.now() - p.at > PENDING_MS) throw new Error('That command has expired. Ask EVANI AI again.')
  return p.req
}

// ---- Running ----

const running = new Set<RunningCommand>()

export async function executeCommand(req: TessCommandRequest, approved: 'auto' | 'user'): Promise<{ result: TessCommandResult; verdict: CommandVerdict }> {
  // Checked again right before it runs: the settings may have changed, and so may Evani.App's processes.
  const settings = commandSettings()
  if (!settings.enabled) throw new Error('Running commands is turned off in Settings › Voice.')
  const verdict = classifyCommand(req.command, commandContext(req.shell, req.cwd))
  // Something normally never run goes ahead only after your click, and only for the
  // reasons you asked for in your own words (src/shared/tessCommand.ts mayRun).
  const notNow = mayRun(verdict, req, approved, settings.askAlways)
  if (notNow) {
    if (verdict.tier === 'refused') logRefused(req, verdict)
    throw new Error(notNow)
  }
  const run = runShellCommand({ command: req.command, shell: req.shell, cwd: req.cwd, timeoutMs: req.timeoutMs,
    extraEnv: req.projectId ? projectKeyEnv(req.projectId) : undefined,
    redact: redactSecrets
  })
  running.add(run)
  let result: TessCommandResult
  try {
    result = await run.result
  } finally {
    running.delete(run)
  }
  log({
    id: crypto.randomUUID(),
    at: Date.now(),
    project: req.project,
    folder: req.cwd,
    command: redactSecrets(req.command),
    shell: req.shell,
    tier: verdict.tier,
    outcome: outcomeOf(result),
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    approved,
    ...(verdict.tier === 'refused' ? { override: true, reason: verdict.refusal } : {})
  })
  return { result, verdict }
}

// Stop on the card: every command EVANI AI is running ends now.
export function stopCommands(): number {
  const n = running.size
  for (const r of running) r.stop()
  return n
}

// ---- History ----

const logFile = () => path.join(app.getPath('userData'), 'tess-commands.json')
let history: TessCommandLogEntry[] | null = null

export function getCommandLog(): TessCommandLogEntry[] {
  if (!history) {
    try {
      const parsed = JSON.parse(fs.readFileSync(logFile(), 'utf8'))
      history = Array.isArray(parsed) ? parsed : []
    } catch {
      history = []
    }
  }
  return history!
}

function log(entry: TessCommandLogEntry): void {
  history = addCommandLog(getCommandLog(), entry)
  try {
    writeFileAtomicSync(logFile(), JSON.stringify(history, null, 1)) // never cut short by a crash (code audit 2026-10-22)
  } catch (e) {
    console.warn('[tess] could not save the command history:', (e as Error).message)
  }
}

export function logRefused(req: TessCommandRequest, verdict: CommandVerdict): void {
  log({
    id: crypto.randomUUID(),
    at: Date.now(),
    project: req.project,
    folder: req.cwd,
    command: req.command,
    shell: req.shell,
    tier: 'refused',
    outcome: 'refused',
    ...(verdict.refusal ? { reason: verdict.refusal } : {})
  })
}

export function clearCommandLog(): TessCommandLogEntry[] {
  history = []
  fs.rmSync(logFile(), { force: true })
  return history
}

// Settings > Voice > "Show the file": the history file in Explorer.
export function showCommandLog(): void {
  if (!fs.existsSync(logFile())) {
    fs.mkdirSync(path.dirname(logFile()), { recursive: true })
    fs.writeFileSync(logFile(), JSON.stringify(getCommandLog(), null, 1))
  }
  shell.showItemInFolder(logFile())
}
