// Each program's use of the graphics card on Windows (the GPU Engine and GPU Process Memory counters), for
// resource_check's footprint line (footprintCore.ts withGpu). One look takes seconds, so it is kept for 20 s and never
// run twice at once; null where the counters do not exist (other systems, an old Windows) and for a headless test run.

import { execFile } from 'node:child_process'
import path from 'node:path'
import { parseGpuProcUse, type GpuProcUse } from './footprintCore'
import { GPU_COUNTERS_SCRIPT, GPU_PROC_MEMORY_SCRIPT } from './resourceCheckCore'

const KEEP_MS = 20_000
let kept: { at: number; use: GpuProcUse | null } | null = null
let looking: Promise<GpuProcUse | null> | null = null

export function gpuProcUseNow(): Promise<GpuProcUse | null> {
  if (process.platform !== 'win32') return Promise.resolve(null)
  if (kept && Date.now() - kept.at < KEEP_MS) return Promise.resolve(kept.use)
  if (looking) return looking
  const ps = path.join(process.env.SystemRoot || 'C:\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  looking = new Promise<GpuProcUse | null>((resolve) => {
    try {
      execFile(ps, ['-NoProfile', '-NonInteractive', '-Command', `${GPU_COUNTERS_SCRIPT};${GPU_PROC_MEMORY_SCRIPT}`], { windowsHide: true, timeout: 25_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) =>
        resolve(err ? null : parseGpuProcUse(String(stdout)))
      )
    } catch {
      resolve(null)
    }
  })
    .then((use) => {
      kept = { at: Date.now(), use }
      return use
    })
    .finally(() => {
      looking = null
    })
  return looking
}
