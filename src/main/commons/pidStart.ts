// When a program started, by its process id: the ledger's lock tells a dead writer's id that Windows gave to a newer
// program from the writer itself (ledger.ts holderGone; 25 Nov 2026). No Electron here; tests load this file directly.
import { execFile } from 'node:child_process'

// This process's start by its own clock: a moment after the system's own start time, never before it, so a lock it
// took is never mistaken for one that is older than it.
const OWN_START_MS = Date.now() - process.uptime() * 1000

// When the program with this id started (ms since 1970), or null when that can't be told (then its id alone counts).
// Windows: one hidden CIM look (it answers for every program, a protected one too); elsewhere `ps`.
export function realPidStarted(pid: number): Promise<number | null> {
  const id = Math.trunc(pid)
  if (!Number.isInteger(id) || id <= 0) return Promise.resolve(null)
  if (id === process.pid) return Promise.resolve(OWN_START_MS)
  return new Promise((resolve) => {
    const done = (error: Error | null, out: string, parse: (s: string) => number): void => {
      const ms = error ? NaN : parse(String(out ?? '').trim())
      resolve(Number.isFinite(ms) && ms > 0 ? ms : null)
    }
    if (process.platform === 'win32') {
      const script = `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${id}" -Property CreationDate -ErrorAction SilentlyContinue; if ($p -and $p.CreationDate) { ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() }`
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 15_000 }, (error, out) => done(error, out, Number))
    } else {
      execFile('ps', ['-o', 'lstart=', '-p', String(id)], { windowsHide: true, timeout: 10_000 }, (error, out) => done(error, out, Date.parse))
    }
  })
}
