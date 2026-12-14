// Workers' work runs at "below normal" priority, so the PC stays smooth for you
// while they build, test and screenshot.
//
// Why. On 8 October 2026 the PC froze while several projects' workers ran
// Gradle builds, full test suites, typechecks and headless browsers at once,
// all at normal priority: every core busy, your browser "pausing", even
// `git diff` taking minutes. Windows gives a new program "below normal"
// priority when whatever started it has it, so lowering a chat's Claude Code
// process once, right after it starts, covers everything its orchestrator and
// workers run from then on (builds, tests, browsers, anything left running).
// Below normal still uses the whole PC when it is free; it only gives way to
// what you are using. Evani.App's window, EVANI AI and App Studio keep normal
// priority.
//
// How. The SDK doesn't say which process it started (its wrapper hides the
// pid), and swapping in our own spawner would lose the SDK's error details. So
// after chat.ts starts a session, one PowerShell call (debounced, itself below
// normal) lists Evani.App's claude.exe children created since then, and those
// still at normal priority are lowered.

import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

const DEBOUNCE_MS = 1500
const TIMEOUT_MS = 20_000

// A program Evani.App starts as work, not as part of itself (an app's dev
// server or build, a window update's build, git, netstat, tasklist...): below
// normal, so it gives way to the window when the PC is busy. Whatever it starts
// in turn inherits that. Never fails: at worst it stays at normal priority.
export function lowerPriority(child: { pid?: number } | null | undefined): void {
  if (!child?.pid) return
  try {
    os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
  } catch {
    // Gone already, or not allowed: fine at normal priority.
  }
}

export function childListScript(parentPid: number, name: string): string {
  const safeName = name.replace(/[^\w.-]/g, '')
  return [
    "$ErrorActionPreference='SilentlyContinue'; $ProgressPreference='SilentlyContinue'",
    `foreach ($p in Get-CimInstance Win32_Process -Filter "ParentProcessId=${Math.trunc(parentPid)} AND Name='${safeName}'" -Property ProcessId,CreationDate) {`,
    "  [Console]::Out.WriteLine([string]$p.ProcessId + ' ' + ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds())",
    '}'
  ].join('\n')
}

// "pid created" lines -> the pids created at or after `since`.
export function newChildren(text: string, since: number): number[] {
  const out: number[] = []
  for (const line of text.split(/\r?\n/)) {
    const [pid, created] = line.trim().split(/\s+/).map(Number)
    if (Number.isInteger(pid) && pid > 0 && Number.isFinite(created) && created >= since) out.push(pid)
  }
  return out
}

// Lower `name` children of `parentPid` created since `since` that still run at
// normal priority. Resolves with the pids it lowered.
export function lowerNewChildren(o: { parentPid: number; name: string; since: number }): Promise<number[]> {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve([])
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    let out = ''
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(childListScript(o.parentPid, o.name), 'utf16le').toString('base64')], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      })
    } catch {
      return resolve([])
    }
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
    } catch {
      // Fine at normal priority.
    }
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS)
    timer.unref?.()
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (d: string) => {
      if (out.length < 1_000_000) out += d // a pid and a time per line: never near this
    })
    child.on('error', () => {})
    child.on('close', () => {
      clearTimeout(timer)
      const lowered: number[] = []
      for (const pid of newChildren(out, o.since)) {
        try {
          // 0 = normal: leave anything someone already set alone.
          if (os.getPriority(pid) !== os.constants.priority.PRIORITY_NORMAL) continue
          os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
          lowered.push(pid)
        } catch {
          // Gone already.
        }
      }
      resolve(lowered)
    })
  })
}

// Requests a moment apart share one run (from the earliest `since` asked for),
// and only one run is ever going: a request that comes while one runs waits,
// and one more run follows when it ends. So a burst of new sessions never
// starts PowerShells side by side.
export function createCoalescedRunner(run: (since: number) => Promise<unknown>, debounceMs: number): (since: number) => void {
  let pendingSince: number | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let running = false
  const schedule = () => {
    timer = setTimeout(fire, debounceMs)
    timer.unref?.()
  }
  function fire() {
    timer = null
    if (running || pendingSince === null) return
    const from = pendingSince
    pendingSince = null
    running = true
    let p: Promise<unknown>
    try {
      p = Promise.resolve(run(from))
    } catch (e) {
      p = Promise.reject(e)
    }
    void p
      .catch(() => undefined)
      .then(() => {
        running = false
        if (pendingSince !== null && !timer) schedule()
      })
  }
  return (since: number) => {
    pendingSince = pendingSince === null ? since : Math.min(pendingSince, since)
    if (timer || running) return
    schedule()
  }
}

let listener: ((pids: number[]) => void) | null = null

export function onSessionsLowered(fn: (pids: number[]) => void): void {
  listener = fn
}

const requestLowering = createCoalescedRunner(async (since) => {
  const pids = await lowerNewChildren({ parentPid: process.pid, name: 'claude.exe', since })
  if (pids.length) listener?.(pids)
}, DEBOUNCE_MS)

// Called by chat.ts just after it starts a session (several at once share one call).
export function lowerNewSessions(): void {
  requestLowering(Date.now() - 3000) // the process was created a moment ago; clocks differ a little
}
