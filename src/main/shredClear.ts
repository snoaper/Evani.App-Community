// Runs shredClearCore.ts for real (no Electron): one hidden PowerShell look at every program and scheduled task, the
// facts of what Evani.App started (procRegistry.ts's register, its own roots and live helper hosts), switching the
// project's scheduled tasks off (never deleting them) and closing a program by its id, only while it is still the
// program that started then (a reused id is another program). Wired into Shred by shred.ts.

import { killTree } from './killTree'
import { registerNow } from './procRegistry'
import { liveHostRecords } from './helperHostRoots'
import { runPowerShell } from './projectOsTasks'
import { disableScript, endScript, fullName, taskResults } from './projectOsTasksCore'
import { CLEAR_SNAPSHOT_SCRIPT, clearForShred, parseClearSnapshot, type ClearOutcome, type LiveProc } from './shredClearCore'

async function stillSame(p: LiveProc): Promise<boolean> {
  if (!p.created || process.platform !== 'win32') return false
  const out = await runPowerShell(`try { ([DateTimeOffset](Get-Process -Id ${Math.trunc(p.pid)} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds() } catch { '' }`, 15_000).catch(() => '')
  const ms = Number(String(out).trim())
  return Number.isFinite(ms) && ms > 0 && Math.abs(ms - p.created) < 1500
}

export function clearFor(folder: string, paths: readonly string[], log: (line: string) => void): Promise<ClearOutcome | null> {
  if (process.platform !== 'win32') return Promise.resolve(null)
  return clearForShred(folder, paths, {
    snapshot: async () => parseClearSnapshot(await runPowerShell(CLEAR_SNAPSHOT_SCRIPT, 60_000)),
    facts: () => {
      let hosts: number[] = []
      try {
        hosts = liveHostRecords().map((h) => h.pid)
      } catch {
        hosts = []
      }
      return {
        registered: new Set(registerNow().filter((e) => !e.goneAt).map((e) => e.key)),
        roots: new Set([process.pid, process.ppid, ...hosts])
      }
    },
    disable: async (tasks) => {
      const res = taskResults(await runPowerShell(disableScript(tasks)))
      // Task Scheduler still counts a running one as running: its instance is ended too (its servers are closed by id).
      const running = tasks.filter((t) => t.state === 'Running' && res.ok.has(fullName(t).toLowerCase()))
      if (running.length) await runPowerShell(endScript(running)).catch(() => '')
      return res.ok
    },
    close: async (p) => {
      if (p.pid === process.pid || p.pid === process.ppid || !(await stillSame(p))) return false
      return killTree(p.pid)
    },
    log
  })
}
