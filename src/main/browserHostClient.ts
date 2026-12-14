// Evani.App's side of the browser host (browserHost.ts): starting it, talking
// to it, and noticing when it stops. browser.ts decides what to tell it.
//
// It's started from the same electron.exe with its script, its own profile
// folder (<profile>/browser-host: its GPU cache and such) and an IPC channel,
// the only way in or out. Everything it says is checked (browserHostCore.ts
// parseHostEvent) before anything else sees it. It quits by itself when
// Evani.App goes (the channel closes), and is told to quit before that.

import { app, type BrowserWindow } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { killTree as killTreeAsync } from './killTree'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { BrowserCapture } from '../shared/browser'
import type { PageLoad } from '../shared/browserLoad'
import { hostArgs, parseHostEvent, type HostCommand, type HostEvent } from './browserHostCore'

const READY_TIMEOUT_MS = 20_000
const CAPTURE_TIMEOUT_MS = 10_000
const AGENT_TIMEOUT_MS = 45_000 // a browser_* request: its own waits and script run are capped at 30 s
const LOAD_TIMEOUT_MS = 1500

export interface HostHandlers {
  event(event: HostEvent): void
  // It stopped without being asked (crashed, killed, never got ready: ready
  // false), or deliberate: ended with the axe (terminate), not a crash.
  exit(reason: string, ready: boolean, deliberate: boolean): void
  log(text: string): void
}

export interface BrowserHostClient {
  readonly pid: number | null
  send(command: HostCommand): void
  capture(projectId: string): Promise<BrowserCapture | null>
  metrics(): Promise<{ pid: number; type: string; cpu: number; mb: number }[]>
  // How heavy a project's page is; stuck when the host doesn't answer in time.
  load(projectId: string): Promise<PageLoad | null>
  // The axe for one page: true if the host confirmed within ms.
  kill(projectId: string, ms: number): Promise<boolean>
  // A browser_* tool request on a project's page (browserAgent.ts).
  agent(projectId: string, op: Record<string, unknown>): Promise<{ text: string; isError?: boolean }>
  // End the host process now (the axe): nothing more is heard from it.
  terminate(): void
  stop(): void
}

// The Browser tab's storage: where Electron keeps the 'persist:vibedeck-browser'
// partition in Evani.App's profile (the host opens the same folder, so the pages
// keep their logins).
export const browserPartitionPath = (): string => path.join(app.getPath('userData'), 'Partitions', 'vibedeck-browser')

export function startBrowserHost(win: BrowserWindow, headless: boolean, handlers: HostHandlers): BrowserHostClient {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  delete env.VIBEDECK_HEALTH_FILE
  const args = hostArgs({
    script: path.join(__dirname, 'browserHost.js'),
    profileDir: path.join(app.getPath('userData'), 'browser-host'),
    argv: process.argv,
    // Test instances only: a DevTools port for the host's pages (never in your
    // Evani.App, whatever its environment says).
    debugPort: headless ? (process.env.VIBEDECK_BROWSER_HOST_DEBUG_PORT ?? null) : null,
    // A test instance's pages make no sound on your speakers.
    mute: headless
  })
  const child: ChildProcess = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env, windowsHide: true })
  const waiting = new Map<string, (event: HostEvent) => void>()
  const capturing = new Map<string, Promise<BrowserCapture | null>>()
  const stderr: string[] = [] // its last lines, for the log if it stops
  let stopping = false
  let deliberate = false // ended with the axe
  let ready = false
  let gone = false

  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => {
    for (const line of chunk.split(/\r?\n/)) if (line.trim()) stderr.push(line.slice(0, 500))
    if (stderr.length > 40) stderr.splice(0, stderr.length - 40)
  })

  const readyTimer = setTimeout(() => {
    if (ready || gone) return
    handlers.log(`the browser host didn't start within ${READY_TIMEOUT_MS / 1000}s`)
    child.kill()
  }, READY_TIMEOUT_MS)

  child.on('message', (raw) => {
    if (deliberate) return
    const event = parseHostEvent(raw)
    if (!event) return handlers.log('dropped a message from the browser host that failed the check')
    if (event.type === 'ready') {
      ready = true
      clearTimeout(readyTimer)
    }
    if ((event.type === 'captured' || event.type === 'metrics' || event.type === 'killed' || event.type === 'load' || event.type === 'agentDone') && waiting.has(event.requestId)) {
      waiting.get(event.requestId)!(event)
      waiting.delete(event.requestId)
      return
    }
    if (event.type === 'log') return handlers.log(event.text)
    handlers.event(event)
  })

  const finish = (reason: string) => {
    if (gone) return
    gone = true
    clearTimeout(readyTimer)
    for (const resolve of waiting.values()) resolve({ type: 'log', text: 'gone' })
    waiting.clear()
    capturing.clear()
    if (deliberate) return handlers.exit(reason, ready, true)
    if (!stopping) {
      handlers.log(`the browser host stopped (${reason})${stderr.length ? `; its last output:\n${stderr.slice(-12).join('\n')}` : ''}`)
      handlers.exit(reason, ready, false)
    }
  }
  child.on('exit', (code, signal) => finish(signal ? `signal ${signal}` : `exit code ${code}`))
  child.on('error', (e) => finish(`couldn't start: ${e.message}`))
  child.on('disconnect', () => finish('IPC disconnected'))

  const send = (command: HostCommand) => {
    if (gone || !child.connected) return false
    // Concurrent readers can share one capture, but a page-changing command
    // invalidates that sharing immediately. Never serve a pre-action frame to
    // a caller asking to observe the result of a navigation, resize or action.
    if ('projectId' in command && command.type !== 'capture' && command.type !== 'load') {
      if (command.projectId) capturing.delete(command.projectId)
      else capturing.clear()
    }
    try {
      child.send(command)
      return true // false from child.send means backpressure, not non-delivery.
    } catch {
      return false
    }
  }

  function request<T>(make: (requestId: string) => HostCommand, pick: (event: HostEvent) => T, fallback: T, timeoutMs: number): Promise<T> {
    if (gone || !child.connected) return Promise.resolve(fallback)
    const requestId = randomUUID()
    return new Promise<T>((resolve) => {
      const timer = setTimeout(() => {
        waiting.delete(requestId)
        resolve(fallback)
      }, timeoutMs)
      waiting.set(requestId, (event) => {
        clearTimeout(timer)
        resolve(pick(event))
      })
      if (!send(make(requestId))) {
        waiting.delete(requestId)
        clearTimeout(timer)
        resolve(fallback)
      }
    })
  }

  // First: where the pages' storage is, Evani.App's window (to sit above it), test mode.
  send({ type: 'init', partitionPath: browserPartitionPath(), owner: win.getMediaSourceId(), headless })

  return {
    get pid() {
      return child.pid ?? null
    },
    send,
    capture: (projectId) => {
      const pending = capturing.get(projectId)
      if (pending) return pending
      const capture = request((requestId) => ({ type: 'capture', projectId, requestId }), (e) => (e.type === 'captured' ? e.capture : null), null, CAPTURE_TIMEOUT_MS)
      capturing.set(projectId, capture)
      void capture.finally(() => { if (capturing.get(projectId) === capture) capturing.delete(projectId) })
      return capture
    },
    metrics: () => request((requestId) => ({ type: 'metrics', requestId }), (e) => (e.type === 'metrics' ? e.metrics : []), [], 5000),
    load: (projectId) =>
      request<PageLoad | null>(
        (requestId) => ({ type: 'load', projectId, requestId }),
        (e) => (e.type === 'load' ? e.load : null),
        { cpu: 0, mb: 0, gpuCpu: null, gpuMb: null, stuck: true },
        LOAD_TIMEOUT_MS
      ),
    kill: (projectId, ms) => request((requestId) => ({ type: 'kill', projectId, requestId }), (e) => e.type === 'killed', false, ms),
    agent: (projectId, op) =>
      request(
        (requestId) => ({ type: 'agent', projectId, requestId, op }),
        (e) => (e.type === 'agentDone' ? e.result : { text: 'The browser host stopped.', isError: true }),
        { text: 'The page didn’t answer in time.', isError: true },
        AGENT_TIMEOUT_MS
      ),
    terminate() {
      if (gone || deliberate) return
      deliberate = true
      for (const resolve of waiting.values()) resolve({ type: 'log', text: 'gone' })
      waiting.clear()
      const end = () => {
        try {
          if (!gone) child.kill() // Windows: ends it at once, whatever it's doing
        } catch {
          // Already gone.
        }
      }
      // Its own processes (the stuck page's, the GPU process) end with it on
      // their own, but can take seconds: on Windows they're ended together
      // (the tree is found from this process, so it goes last).
      if (process.platform === 'win32' && child.pid) {
        const timer = setTimeout(end, 1000)
        // taskkill with a time limit: a stuck one is ended too, never left to pile up (killTree.ts).
        void killTreeAsync(child.pid, { timeoutMs: 5000 }).then(() => {
          clearTimeout(timer)
          end()
        })
      } else end()
    },
    stop() {
      if (gone) return
      stopping = true
      send({ type: 'quit' })
      // It quits when the channel closes anyway; make sure.
      setTimeout(() => {
        if (!gone) child.kill()
      }, 1500).unref?.()
      try {
        child.disconnect()
      } catch {
        // Already closed.
      }
    }
  }
}
