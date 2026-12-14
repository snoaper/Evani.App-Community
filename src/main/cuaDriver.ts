// Cua Driver on this PC: the "Set up computer control" download (checks in
// cuaDriverSetupCore.ts) and the one driver process Evani.App runs for desktop
// control (`cua-driver.exe mcp`, spoken to through cuaDriverClientCore.ts).
//
// The process: started on the first desktop action, stopped after two minutes
// without one (or on Stop), at "below normal" priority so the PC stays smooth,
// and tied to Evani.App so it ends with Evani.App, even after a crash: with the
// process owner on, `wrap` starts it through evani-launch inside Evani.App's
// app job (procOwner.ts appOwnedCommand, docs/process-ownership.md); with the
// older helper, processJob.ts adopts it by name (index.ts lists cua-driver.exe).
// Never a service or a scheduled task.
//
// Node only (no Electron), so scripts and tests can use it too.

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { killTree } from './killTree'
import { DESKTOP_NOT_INSTALLED_MESSAGE } from '../shared/computerSwitches'
import {
  DRIVER_ARGS,
  createMcpClient,
  driverEnv,
  initialize,
  listTools,
  outcomeOf,
  type DriverTool,
  type McpClient,
  type ToolOutcome
} from './cuaDriverClientCore'
import { driverPaths, hostAllowed, isInstalled, parseSignatures, runSetup, signatureScript, type DriverPaths, type SetupDeps, type SetupResult, type SetupStatus } from './cuaDriverSetupCore'

export const DRIVER_IDLE_MS = 2 * 60_000
const system32 = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
const powershell = () => path.join(system32(), 'WindowsPowerShell', 'v1.0', 'powershell.exe')

export const pathsFor = (userData: string): DriverPaths => driverPaths(userData, undefined, path.sep)
export const driverInstalled = (userData: string): boolean => isInstalled(pathsFor(userData), (p) => fs.existsSync(p))

// ---- Setup ----

function runQuiet(exe: string, args: string[], timeoutMs: number): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let child: ChildProcess
    try {
      child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      return resolve({ code: -1, out, err: String(e) })
    }
    const timer = setTimeout(() => child.kill(), timeoutMs)
    child.stdout?.on('data', (c) => (out += c))
    child.stderr?.on('data', (c) => (err += c))
    child.on('error', (e) => (err += String(e)))
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, out, err })
    })
  })
}

async function fetchChecked(url: string): Promise<Response> {
  if (!hostAllowed(url)) throw new Error(`refused to download from ${new URL(url).hostname}`)
  const res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'Evani.App-setup' } })
  if (!hostAllowed(res.url || url)) throw new Error(`the download was redirected to an unexpected site`)
  if (!res.ok) throw new Error(`the release site answered ${res.status}`)
  return res
}

export function realSetupDeps(onStatus: (s: SetupStatus) => void): SetupDeps {
  return {
    arch: process.arch,
    async fetchText(url) {
      const res = await fetchChecked(url)
      const text = await res.text()
      if (text.length > 256 * 1024) throw new Error('the checksum list is unexpectedly large')
      return text
    },
    async download(url, file, o) {
      const res = await fetchChecked(url)
      if (!res.body) throw new Error('the download was empty')
      const hash = createHash('sha256')
      const out = fs.createWriteStream(file)
      let bytes = 0
      const reader = res.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          bytes += value.byteLength
          if (bytes > o.maxBytes) throw new Error('the download is larger than expected')
          hash.update(value)
          if (!out.write(value)) await new Promise<void>((r) => out.once('drain', () => r()))
          o.onProgress(bytes)
        }
      } finally {
        await new Promise<void>((r) => out.end(() => r()))
      }
      return { sha256: hash.digest('hex'), bytes }
    },
    async extract(zip, dir) {
      // Windows' own tar.exe unpacks zips; nothing downloaded runs here.
      const r = await runQuiet(path.join(system32(), 'tar.exe'), ['-xf', zip, '-C', dir], 120_000)
      if (r.code !== 0) throw new Error(`unpacking failed (${(r.err || r.out).trim().slice(0, 200)})`)
    },
    async signatures(dir) {
      const r = await runQuiet(powershell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(signatureScript(dir), 'utf16le').toString('base64')], 60_000)
      return parseSignatures(r.out)
    },
    mkdir: async (d) => void fs.mkdirSync(d, { recursive: true }),
    remove: async (p) => fs.rmSync(p, { recursive: true, force: true }),
    rename: async (a, b) => fs.renameSync(a, b),
    writeFile: async (f, t) => fs.writeFileSync(f, t),
    exists: (p) => fs.existsSync(p),
    now: Date.now,
    onStatus,
    join: (...p) => path.join(...p)
  }
}

let setupRun: Promise<SetupResult> | null = null
export function setupDriver(userData: string, onStatus: (s: SetupStatus) => void): Promise<SetupResult> {
  if (setupRun) return setupRun
  setupRun = runSetup(realSetupDeps(onStatus), pathsFor(userData)).finally(() => {
    setupRun = null
  })
  return setupRun
}
export const setupRunning = (): boolean => !!setupRun

// ---- The driver process ----

export interface DriverProcess {
  call(tool: string, args: Record<string, unknown>, signal?: AbortSignal, timeoutMs?: number): Promise<ToolOutcome>
  tools(): Promise<Map<string, DriverTool>>
  stop(): void
  running(): boolean
  pid(): number | undefined
}

// `wrap`: how to start it owned (a launcher and its arguments), or null to start it directly.
export function createDriverProcess(o: {
  userData: string
  version: string
  log?: (line: string) => void
  idleMs?: number
  wrap?: (exe: string, args: string[]) => { file: string; args: string[] } | null
}): DriverProcess {
  const paths = pathsFor(o.userData)
  const home = path.join(paths.root, 'home')
  let child: ChildProcess | null = null
  let client: McpClient | null = null
  let starting: Promise<{ client: McpClient; tools: Map<string, DriverTool> }> | null = null
  let tools: Map<string, DriverTool> | null = null
  let idle: ReturnType<typeof setTimeout> | null = null
  let stderrTail = ''

  const stop = () => {
    const c = child
    child = null
    client?.closed('The driver was stopped.')
    client = null
    starting = null
    tools = null
    if (idle) clearTimeout(idle)
    idle = null
    if (c?.pid) {
      try {
        c.stdin?.end()
      } catch {
        // Already closed.
      }
      void killTree(c.pid)
    }
  }

  const armIdle = () => {
    if (idle) clearTimeout(idle)
    idle = setTimeout(() => {
      if (client && client.pending() > 0) return armIdle()
      o.log?.('Desktop control: driver stopped after two idle minutes')
      stop()
    }, o.idleMs ?? DRIVER_IDLE_MS)
    idle.unref?.()
  }

  const start = (): Promise<{ client: McpClient; tools: Map<string, DriverTool> }> => {
    if (starting) return starting
    starting = (async () => {
      if (!fs.existsSync(paths.exe)) throw new Error(DESKTOP_NOT_INSTALLED_MESSAGE)
      fs.mkdirSync(home, { recursive: true })
      const how = o.wrap?.(paths.exe, [...DRIVER_ARGS]) ?? { file: paths.exe, args: [...DRIVER_ARGS] }
      const proc = spawn(how.file, how.args, { cwd: home, env: driverEnv(process.env, home), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      child = proc
      if (proc.pid) {
        try {
          os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
        } catch {
          // Not allowed: it still works, at normal priority.
        }
      }
      const c = createMcpClient({ write: (line) => void proc.stdin?.write(line) })
      client = c
      proc.stdout?.on('data', (chunk) => c.feed(chunk))
      proc.stderr?.on('data', (chunk) => (stderrTail = (stderrTail + chunk).slice(-2000)))
      proc.stdin?.on('error', () => undefined)
      const gone = (why: string) => {
        c.closed(why)
        if (child === proc) {
          child = null
          client = null
          starting = null
          tools = null
        }
      }
      proc.on('error', (e) => gone(`The driver couldn't start: ${e.message}`))
      proc.on('exit', (code) => gone(`The driver stopped${code ? ` (code ${code})` : ''}.${stderrTail ? ` ${stderrTail.trim().split('\n').pop()?.slice(0, 200)}` : ''}`))
      await initialize(c, o.version)
      const t = await listTools(c)
      tools = t
      o.log?.(`Desktop control: driver started (pid ${proc.pid}, ${t.size} tools)`)
      return { client: c, tools: t }
    })()
    starting.catch(() => stop())
    return starting
  }

  return {
    async call(tool, args, signal, timeoutMs) {
      const { client: c } = await start()
      armIdle()
      try {
        return outcomeOf(await c.request('tools/call', { name: tool, arguments: args }, { signal, timeoutMs }))
      } finally {
        armIdle()
      }
    },
    async tools() {
      return tools ?? (await start()).tools
    },
    stop,
    running: () => !!child,
    pid: () => child?.pid
  }
}
