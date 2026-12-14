// Runs Restart & update's pre-flight check (updatePreflightCore.ts) on the folder
// the update builds from: the project's type check, `tsc --noEmit -p tsconfig.json`,
// with the running app's own Node, at below-normal priority, while everything keeps
// running. It writes nothing (no out/, no build info). About 7 s on this repo.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { preflightFromRun, type PreflightResult } from './updatePreflightCore'

const TIMEOUT_MS = 3 * 60_000
const MAX_OUTPUT = 512 * 1024

export function runPreflight(repo: string): Promise<PreflightResult> {
  const started = Date.now()
  const tsc = path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc')
  const config = path.join(repo, 'tsconfig.json')
  if (!fs.existsSync(tsc) || !fs.existsSync(config)) {
    return Promise.resolve(preflightFromRun({ code: null, output: '', ms: 0, error: "TypeScript isn't installed in the folder" }))
  }
  // The app's own Node (in Electron: Electron as Node). Not the shell's sidecar.
  const env: Record<string, string | undefined> = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  for (const key of Object.keys(env)) if (/^(EVANI_SHELL|VIBEDECK_HEALTH_FILE$)/.test(key)) delete env[key]
  return new Promise((resolve) => {
    let output = ''
    let settled = false
    const done = (r: { code: number | null; timedOut?: boolean; error?: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(preflightFromRun({ ...r, output, ms: Date.now() - started }))
    }
    const child = spawn(process.execPath, [tsc, '--noEmit', '-p', config, '--pretty', 'false', '--incremental', 'false'], { cwd: repo, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
    } catch {
      // Normal priority then; it is short.
    }
    const take = (d: Buffer) => {
      if (output.length < MAX_OUTPUT) output += String(d)
    }
    child.stdout?.on('data', take)
    child.stderr?.on('data', take)
    child.once('error', (e) => done({ code: null, error: e.message }))
    child.once('close', (code) => done({ code }))
    const timer = setTimeout(() => {
      child.kill()
      done({ code: null, timedOut: true })
    }, TIMEOUT_MS)
  })
}
