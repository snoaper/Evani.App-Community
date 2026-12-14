// One look at the whole process list (resourceCensusCore.ts reads it), shared by the
// computer-use guard (resourceGuard.ts) and pausing jobs (jobFreeze.ts). Windows: one
// PowerShell call; macOS and Linux: ps. Each row carries its start time, so a reused
// process id is never taken for the program it used to be.

import { execFile } from 'node:child_process'
import path from 'node:path'
import { CENSUS_SCRIPT, PS_ARGS, PS_START_ARGS, parsePsCensus, parsePsStarts, parseWindowsCensus, type ProcRow } from './resourceCensusCore'

export const powershellExe = (): string =>
  path.join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

export function run(file: string, args: string[], timeout: number): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : String(stdout)))
    } catch {
      resolve(null)
    }
  })
}

export async function readRows(): Promise<ProcRow[] | null> {
  if (process.platform === 'win32') {
    const out = await run(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', CENSUS_SCRIPT], 40_000)
    return out ? parseWindowsCensus(out) : null
  }
  const [out, starts] = await Promise.all([run('ps', PS_ARGS, 10_000), run('ps', PS_START_ARGS, 10_000)])
  const rows = out ? parsePsCensus(out) : null
  if (!rows) return null
  const at = starts ? parsePsStarts(starts) : new Map<number, string>()
  return rows.map((r) => (at.has(r.pid) ? { ...r, created: at.get(r.pid) } : r))
}
