// The stray-console safety net, wired up (the rules and the watcher's script: strayConsoleCore.ts; SAFE-16).
// On Windows, while "Hide empty project console windows" is on (Settings › Computer use; unset: on), one hidden
// PowerShell lists the visible terminal windows every 2 seconds. A window not seen before gets one look at the process
// table; when it is provably a project's empty background console (strayDecision) and the owner hasn't used it, its
// handle goes into the hide file and the watcher hides it (SW_HIDE: nothing is closed or stopped). Each hide is written
// to logs/stray-consoles.log and the activity log. Never in headless test instances (no real screen to look at),
// unless EVANI_STRAY_CONSOLES=1 (a test that brings its own windows).

import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { app } from 'electron'
import { STRAY_WATCH_SCRIPT, WATCH_EVERY_MS, hideLine, noteFocus, parseLook, strayDecision, type Look, type Proc, type TermWindow } from './strayConsoleCore'
import { liveHostRecords } from './helperHostRoots'
import { getState } from './store'

const RESTART_GAP_MS = 60_000
const say = (line: string) => console.log(`[stray consoles] ${line}`)

let child: ChildProcess | null = null
let on = false
let lastStart = 0
let buffer = ''
let restartTimer: ReturnType<typeof setTimeout> | null = null
let note: (line: string) => void = () => undefined
// hwnd → how often it was judged. A window is judged once; only "no program found" (it was still starting) is looked at
// again, up to 3 times, so the owner's own terminals (whose titles change with every command) cost one look each.
const judged = new Map<number, number>()
const again = new Set<number>()
const focus = { behind: new Set<number>(), used: new Set<number>() }
let checking = false

function dataDir(): string {
  try {
    return app.getPath('userData')
  } catch {
    return os.tmpdir()
  }
}
const hideFile = () => path.join(dataDir(), 'stray-consoles-hide.txt')

function logHide(line: string): void {
  try {
    const dir = path.join(dataDir(), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'stray-consoles.log'), line + '\n')
  } catch {
    /* the activity log still has it */
  }
}

function scriptFile(): string {
  const f = path.join(dataDir(), 'stray-consoles-watch.ps1')
  try {
    if (!fs.existsSync(f) || fs.readFileSync(f, 'utf8') !== STRAY_WATCH_SCRIPT) fs.writeFileSync(f, STRAY_WATCH_SCRIPT)
  } catch {
    /* the start fails and is retried later */
  }
  return f
}

// The process table, once per new window (hidden PowerShell; about a second).
function processTable(): Promise<Map<number, Proc>> {
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const cmd =
    "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate,CommandLine | ForEach-Object { $c = 0; if ($_.CreationDate) { $c = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }; " +
    "'{0}|{1}|{2}|{3}|{4}' -f $_.ProcessId,$_.ParentProcessId,$_.Name,$c,(([string]$_.CommandLine) -replace '[\\r\\n|]',' ') }"
  return new Promise((resolve) => {
    execFile(ps, ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }, (_e, stdout) => {
      const procs = new Map<number, Proc>()
      for (const line of String(stdout ?? '').split(/\r?\n/)) {
        const [pid, ppid, name, created, ...rest] = line.split('|')
        if (!pid || !name) continue
        procs.set(Number(pid), { pid: Number(pid), ppid: Number(ppid), name, created: Number(created), cmd: rest.join('|') })
      }
      resolve(procs)
    })
  })
}

function context(): { roots: Set<number>; folders: string[] } {
  const roots = new Set<number>([process.pid])
  if (process.ppid) roots.add(process.ppid) // the Rust shell above the app
  for (const h of liveHostRecords()) roots.add(h.pid)
  const folders = getState().projects.map((p) => p.path).filter((p): p is string => typeof p === 'string' && p.length > 3)
  return { roots, folders }
}

async function onLook(look: Look): Promise<void> {
  noteFocus(look, focus)
  for (const h of look.hidden) say(`hid window ${h}`)
  const live = new Set(look.windows.map((w) => w.hwnd))
  for (const h of [...judged.keys()]) if (!live.has(h)) judged.delete(h)
  for (const h of [...again]) if (!live.has(h)) again.delete(h)
  const fresh = look.windows.filter((w) => (!judged.has(w.hwnd) || (again.has(w.hwnd) && (judged.get(w.hwnd) ?? 0) < 3)) && !focus.used.has(w.hwnd))
  if (!fresh.length || checking) return
  checking = true
  try {
    const procs = await processTable()
    const ctx = { ...context(), used: focus.used }
    const hide: TermWindow[] = []
    for (const w of fresh) {
      judged.set(w.hwnd, (judged.get(w.hwnd) ?? 0) + 1)
      const v = strayDecision(w, procs, ctx)
      if (!v.hide) {
        if (/^no program found|^its program is gone/.test(v.why)) again.add(w.hwnd)
        else again.delete(w.hwnd)
        continue
      }
      again.delete(w.hwnd)
      const line = hideLine(w, v)
      logHide(line)
      note(`Hid an empty console window from ${v.program.name} (${v.why}); it keeps running.`)
      hide.push(w)
    }
    if (hide.length) fs.appendFileSync(hideFile(), hide.map((w) => String(w.hwnd)).join('\n') + '\n')
  } catch (e) {
    say(`check failed: ${(e as Error).message}`)
  } finally {
    checking = false
  }
}

function start(): void {
  if (child || !on || process.platform !== 'win32') return
  if (Date.now() - lastStart < RESTART_GAP_MS) {
    restartTimer ??= setTimeout(() => { restartTimer = null; start() }, RESTART_GAP_MS)
    return
  }
  lastStart = Date.now()
  buffer = ''
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  let proc: ChildProcess
  try {
    proc = spawn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile(), '-Parent', String(process.pid), '-Every', String(WATCH_EVERY_MS), '-HideFile', hideFile()], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    })
  } catch (e) {
    say(`couldn't start: ${(e as Error).message}`)
    return
  }
  child = proc
  try { if (proc.pid) os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL) } catch { /* normal priority */ }
  proc.stdout?.setEncoding('utf8')
  proc.stdout?.on('data', (d: string) => {
    buffer += d
    if (buffer.length > 1024 * 1024) buffer = buffer.slice(-64 * 1024)
    // Whole looks only: each starts with L|; the last one may still be arriving.
    const parts = buffer.split(/(?=^L\|)/m)
    buffer = parts.pop() ?? ''
    const last = parts.length ? parseLook(parts[parts.length - 1]) : null
    if (last) void onLook(last)
  })
  proc.on('error', () => undefined)
  proc.on('exit', (code) => {
    if (child === proc) child = null
    if (on) {
      say(`watcher ended (${code ?? 'signal'}); starting again in a minute`)
      start()
    }
  })
  say(`watching for empty project console windows (pid ${proc.pid})`)
}

function stop(): void {
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null }
  const c = child
  child = null
  if (c?.pid) {
    try { c.kill() } catch { /* gone */ }
  }
}

/** Turns the safety net on or off (Settings; at start). `activity` gets one plain line per hidden window. */
export function setStrayConsoles(enabled: boolean, activity?: (line: string) => void): void {
  if (activity) note = activity
  on = enabled && process.platform === 'win32'
  if (on) start()
  else stop()
}
