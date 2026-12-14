// Stopping a process and everything it started, with a time limit on the
// stopping itself. Windows' taskkill can hang (it has been seen to wait forever
// and pile up by the hundreds), so it's never waited on for long: after the
// limit Evani.App carries on, and a taskkill that's still running is ended too.
// In the main process only the async form is used where possible; the sync
// form is for exit paths and always has a short limit.
// No Electron here, so tests run it in Node (tests/killTree.test.mjs).

import { spawn, spawnSync } from 'node:child_process'

export const KILL_TIMEOUT_MS = 8000

export function taskkillArgs(pid: number, tree = true): string[] {
  return ['/PID', String(Math.trunc(pid)), ...(tree ? ['/T'] : []), '/F']
}

const validPid = (pid: number | undefined): pid is number => typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid !== process.pid

function signalTree(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL') // its process group, where it has one
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
}

// Ends `pid` and what it started. Resolves (never rejects) within `timeoutMs`
// plus a moment: true if taskkill said it worked.
export function killTree(pid: number | undefined, o: { timeoutMs?: number; tree?: boolean } = {}): Promise<boolean> {
  if (!validPid(pid)) return Promise.resolve(false)
  if (process.platform !== 'win32') {
    signalTree(pid)
    return Promise.resolve(true)
  }
  return new Promise((resolve) => {
    let done = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(ok)
    }
    let k: ReturnType<typeof spawn>
    try {
      k = spawn('taskkill', taskkillArgs(pid, o.tree !== false), { windowsHide: true, stdio: 'ignore' })
    } catch {
      return finish(false)
    }
    timer = setTimeout(() => {
      // Stuck: don't wait any longer, and don't leave it running either.
      try {
        k.kill()
      } catch {
        // Gone.
      }
      finish(false)
    }, o.timeoutMs ?? KILL_TIMEOUT_MS)
    timer.unref?.()
    k.on('exit', (code) => finish(code === 0))
    k.on('error', () => finish(false))
  })
}

// The same, waiting (exit paths only): never longer than `timeoutMs`.
export function killTreeSync(pid: number | undefined, o: { timeoutMs?: number; tree?: boolean } = {}): boolean {
  if (!validPid(pid)) return false
  if (process.platform !== 'win32') {
    signalTree(pid)
    return true
  }
  try {
    const r = spawnSync('taskkill', taskkillArgs(pid, o.tree !== false), { windowsHide: true, stdio: 'ignore', timeout: o.timeoutMs ?? 3000, killSignal: 'SIGKILL' })
    return r.status === 0
  } catch {
    return false
  }
}
