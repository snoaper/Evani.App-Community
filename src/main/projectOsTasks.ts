// Runs projectOsTasksCore.ts for real: PowerShell (always hidden, SAFE-16),
// stopping a process tree (killTree.ts) and the saved record of what a paused
// project's hold disabled and stopped (paused-os-tasks.json in Evani.App's data
// folder). No Electron here: workPause.ts wires it to Pause and Resume, and
// scripts/pause-os-tasks.mjs uses it from the command line.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { killTree } from './killTree'
import { createOsTaskHolder, type OsHoldFile, type OsTaskHolder } from './projectOsTasksCore'

export const HOLD_FILE = 'paused-os-tasks.json'

export function runPowerShell(script: string, timeoutMs = 90_000): Promise<string> {
  if (process.platform !== 'win32') return Promise.resolve(script.includes('ConvertTo-Json') ? '{"tasks":[],"procs":[],"schedulePid":0}' : '')
  const encoded = Buffer.from(`[Console]::OutputEncoding = [Text.Encoding]::UTF8\n${script}`, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => (error && !stdout ? reject(new Error(String(stderr || error.message).trim().slice(0, 400))) : resolve(String(stdout)))
    )
  })
}

export function osTaskHolder(dataDir: string, log: (line: string) => void = (line) => console.log(`[pause] ${line}`)): OsTaskHolder {
  const file = path.join(dataDir, HOLD_FILE)
  return createOsTaskHolder({
    ps: (script) => runPowerShell(script),
    killTree: (pid) => killTree(pid),
    load: () => {
      try {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as OsHoldFile
        return saved?.version === 1 && Array.isArray(saved.holds) ? saved : null
      } catch {
        return null
      }
    },
    save: (data) => {
      if (!data.holds.length) {
        fs.rmSync(file, { force: true })
        return
      }
      fs.mkdirSync(dataDir, { recursive: true })
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2))
      fs.renameSync(`${file}.tmp`, file)
    },
    now: Date.now,
    log
  })
}
