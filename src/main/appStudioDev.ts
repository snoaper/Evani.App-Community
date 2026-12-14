// Running things for App Studio designs: the design's own Vite dev server
// (on 127.0.0.1 and a free port, for the studio's device frame), npm and the
// Capacitor CLI from the design's own node_modules, and stopping whole
// process trees afterwards (on Windows a child can leave grandchildren).
// Everything runs inside the design folder; Evani.App's own node_modules are
// never used or changed. No Electron here, so the tests and the live script
// run it in plain Node.

import { spawn, type ChildProcess } from 'node:child_process'
import { killTree as killTreeAsync } from './killTree'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { lowerPriority } from './workPriority'

const isWindows = process.platform === 'win32'

// ---- Finding node and npm ----

function onPath(name: string): string | null {
  const exts = isWindows ? ['.exe', '.cmd', ''] : ['']
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const full = path.join(dir, name + ext)
      try {
        if (fs.statSync(full).isFile()) return full
      } catch {
        // not here
      }
    }
  }
  return null
}

// The system's node (not Electron's): the one npm installed the design with.
export function findNode(): string | null {
  return onPath('node')
}

// npm's own script next to that node, so it runs without a shell.
export function findNpmCli(node: string | null = findNode()): string | null {
  if (!node) return null
  const dir = path.dirname(node)
  for (const candidate of [path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')]) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

// The environment for tools working on a design. NODE_ENV is set for the job
// (Evani.App may run with NODE_ENV=production, which would skip dev dependencies
// and make Vite build for production in the dev server).
export function toolEnv(extra: Record<string, string | undefined> = {}, nodeEnv?: 'development' | 'production'): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  delete env.NODE_ENV
  delete env.ELECTRON_RUN_AS_NODE
  delete env.npm_config_production
  delete env.NPM_CONFIG_PRODUCTION
  if (nodeEnv) env.NODE_ENV = nodeEnv
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  return env
}

// ---- Process trees ----

export function killTree(pid: number | undefined): Promise<void> {
  if (!pid) return Promise.resolve()
  return new Promise((resolve) => {
    if (isWindows) {
      // taskkill with a time limit: it can hang, and nothing waits on it for long (killTree.ts).
      void killTreeAsync(pid).then(() => resolve())
    } else {
      try {
        process.kill(-pid, 'SIGTERM')
      } catch {
        try {
          process.kill(pid, 'SIGTERM')
        } catch {
          // already gone
        }
      }
      resolve()
    }
  })
}

// ---- Running a command to the end, line by line ----

export interface RunOptions {
  cwd: string
  env?: Record<string, string>
  onLine?: (line: string, stream: 'out' | 'err') => void
  signal?: AbortSignal
  timeoutMs?: number
  shell?: boolean // a .bat/.cmd (e.g. gradlew.bat) runs through cmd.exe
}

export interface RunResult {
  code: number | null
  output: string // the last ~200 KB of stdout+stderr
  cancelled: boolean
  timedOut: boolean
}

export function runTool(file: string, args: string[], o: RunOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess
    try {
      child =
        o.shell && isWindows
          ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${[file, ...args].map(quoteArg).join(' ')}"`], {
              cwd: o.cwd,
              env: o.env,
              windowsHide: true,
              windowsVerbatimArguments: true,
              stdio: ['ignore', 'pipe', 'pipe']
            })
          : spawn(file, args, { cwd: o.cwd, env: o.env, windowsHide: true, detached: !isWindows, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      reject(e)
      return
    }
    lowerPriority(child) // installs and builds are work: the window comes first
    let output = ''
    let cancelled = false
    let timedOut = false
    let settled = false
    let giveUp: ReturnType<typeof setTimeout> | null = null
    const emit = (raw: string, stream: 'out' | 'err') => {
      // eslint-disable-next-line no-control-regex
      const line = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
      output += line + '\n'
      o.onLine?.(line, stream)
      if (output.length > 400_000) output = output.slice(-200_000)
    }
    const take = (stream: 'out' | 'err') => {
      let partial = ''
      const feed = (chunk: Buffer) => {
        if (settled) return
        const text = partial + chunk.toString('utf8')
        const lines = text.split(/\r?\n|\r/)
        partial = lines.pop() ?? ''
        for (const raw of lines) emit(raw, stream)
        // A "line" that never ends (a progress bar without newlines, binary
        // output) is passed on in pieces rather than kept growing.
        if (partial.length > MAX_PARTIAL_CHARS) {
          emit(partial, stream)
          partial = ''
        }
      }
      // The last line, when the output didn't end with a newline.
      const flush = () => {
        if (partial) emit(partial, stream)
        partial = ''
      }
      return { feed, flush }
    }
    const out = take('out')
    const err = take('err')
    child.stdout?.on('data', out.feed)
    child.stderr?.on('data', err.feed)
    const finish = (code: number | null) => {
      if (settled) return
      out.flush()
      err.flush()
      settled = true
      if (timer) clearTimeout(timer)
      if (giveUp) clearTimeout(giveUp)
      o.signal?.removeEventListener('abort', onAbort)
      resolve({ code, output: output.slice(-200_000), cancelled, timedOut })
    }
    // Ending it: and if it hasn't closed a little after the stopping finished
    // (taskkill can give up), settle anyway so the build doesn't stay "running".
    const stop = () => {
      void killTree(child.pid).then(() => {
        if (settled || giveUp) return
        giveUp = setTimeout(() => finish(null), SETTLE_AFTER_KILL_MS)
        giveUp.unref?.()
      })
    }
    const timer = o.timeoutMs
      ? setTimeout(() => {
          timedOut = true
          stop()
        }, o.timeoutMs)
      : null
    const onAbort = () => {
      cancelled = true
      stop()
    }
    o.signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (e) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (giveUp) clearTimeout(giveUp)
      o.signal?.removeEventListener('abort', onAbort)
      reject(e)
    })
    child.on('close', (code) => finish(code))
  })
}

const MAX_PARTIAL_CHARS = 64 * 1024
const SETTLE_AFTER_KILL_MS = 5000

function quoteArg(a: string): string {
  return /[\s"&|<>^()]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a
}

// npm in a design folder (with dev dependencies, quietly).
export function runNpm(root: string, args: string[], o: Omit<RunOptions, 'cwd'> = {}): Promise<RunResult> {
  const node = findNode()
  const cli = findNpmCli(node)
  const env = o.env ?? toolEnv({}, 'development')
  if (node && cli) return runTool(node, [cli, ...args], { ...o, cwd: root, env })
  return runTool('npm', args, { ...o, cwd: root, env, shell: true })
}

export function installDesign(root: string, o: Omit<RunOptions, 'cwd'> = {}): Promise<RunResult> {
  return runNpm(root, ['install', '--include=dev', '--no-audit', '--no-fund', '--loglevel=error'], { timeoutMs: 10 * 60_000, ...o })
}

// Capacitor's CLI from the design's own node_modules.
export function runCapacitor(root: string, args: string[], o: Omit<RunOptions, 'cwd'> = {}): Promise<RunResult> {
  const node = findNode()
  const bin = path.join(root, 'node_modules', '@capacitor', 'cli', 'bin', 'capacitor')
  if (!node) return Promise.reject(new Error('Node.js wasn’t found. Install it from nodejs.org.'))
  if (!fs.existsSync(bin)) return Promise.reject(new Error('Capacitor isn’t installed in this design yet (npm install).'))
  return runTool(node, [bin, ...args], { env: toolEnv({}, 'production'), ...o, cwd: root })
}

// ---- The dev server ----

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => (port ? resolve(port) : reject(new Error('No free port.'))))
    })
  })
}

function answering(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    const done = (ok: boolean) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(500, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

export interface DevServer {
  root: string
  url: string // http://127.0.0.1:<port>/
  port: number
  pid: number
  startedAt: number
  log: string[] // the last lines it printed
  exited: boolean
  onExit(cb: (code: number | null) => void): void
  stop(): Promise<void>
}

export function viteBin(root: string): string {
  return path.join(root, 'node_modules', 'vite', 'bin', 'vite.js')
}

// Start a design's Vite dev server on 127.0.0.1 and a free port; resolves once it answers.
// `extraEnv`: the project's keys (Settings > Keys, keyVault.ts projectKeyEnv).
export async function startDevServer(
  root: string,
  o: { timeoutMs?: number; onLine?: (line: string) => void; extraEnv?: Record<string, string> } = {}
): Promise<DevServer> {
  const node = findNode()
  if (!node) throw new Error('Node.js wasn’t found. Install it from nodejs.org, then try again.')
  const bin = viteBin(root)
  if (!fs.existsSync(bin)) throw new Error('The design’s building blocks aren’t installed yet (npm install).')
  const port = await freePort()
  const child = spawn(node, [bin, '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--clearScreen', 'false'], {
    cwd: root,
    env: toolEnv({ ...o.extraEnv, BROWSER: 'none', FORCE_COLOR: '0' }, 'development'),
    windowsHide: true,
    detached: !isWindows,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const log: string[] = []
  const exitListeners: ((code: number | null) => void)[] = []
  let exited = false
  let exitCode: number | null = null
  const onData = (chunk: Buffer) => {
    // eslint-disable-next-line no-control-regex
    for (const line of chunk.toString('utf8').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
      if (!line.trim()) continue
      log.push(line)
      if (log.length > 200) log.shift()
      o.onLine?.(line)
    }
  }
  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)
  child.on('exit', (code) => {
    exited = true
    exitCode = code
    server.exited = true
    for (const cb of exitListeners) cb(code)
  })
  child.on('error', (e) => {
    log.push(String(e.message))
    exited = true
  })
  const server: DevServer = {
    root,
    url: `http://127.0.0.1:${port}/`,
    port,
    pid: child.pid ?? 0,
    startedAt: Date.now(),
    log,
    exited: false,
    onExit: (cb) => {
      if (exited) cb(exitCode)
      else exitListeners.push(cb)
    },
    stop: async () => {
      if (exited) return
      await killTree(child.pid)
    }
  }
  const deadline = Date.now() + (o.timeoutMs ?? 30_000)
  while (Date.now() < deadline) {
    if (exited) throw new Error(`The preview server stopped: ${log.slice(-5).join(' ') || `exit code ${exitCode}`}`)
    if (await answering(port)) return server
    await new Promise((r) => setTimeout(r, 150))
  }
  await server.stop()
  throw new Error('The preview server didn’t start in time.')
}
