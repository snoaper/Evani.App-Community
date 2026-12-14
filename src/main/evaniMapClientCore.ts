// Evani.Map: the app's side of the map process (evaniMapProcess.ts; docs/evani-map.md "How it fits Evani.App"). It
// starts that process on the first request (never at app start), hidden, below normal priority, with a heap cap; sends
// requests as JSON lines and matches answers by id; lets it go after ten idle minutes (it is started again when next
// needed); and ends it by its PID on `stop` (the app closing). A request that gets no answer in time fails by itself:
// nothing in the app ever waits on the map for longer than it says.
// The same launch pattern as Project sync's reader (syncReaderCore.ts). Electron-free; tests/evaniMapProcess.test.mjs.

import { spawn, type ChildProcess } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export interface MapLaunch {
  command: string
  flags: string[]
  script: string
  env: NodeJS.ProcessEnv
}
export interface MapEvent {
  event: 'ready' | 'progress' | 'synced' | 'failed'
  key?: string
  [k: string]: unknown
}
export interface MapClient {
  request<T = unknown>(op: string, body?: Record<string, unknown>, timeoutMs?: number): Promise<T>
  /** Hears what the process says between answers; returns how to stop listening. */
  onEvent(cb: (e: MapEvent) => void): () => void
  running(): boolean
  pid(): number | null
  /** How many times the process was started (the tests' proof it is not started early, and comes back). */
  starts(): number
  stop(): void
}

// Only what a Node program and git need to start: no NODE_OPTIONS, nothing else of the user's.
function mapEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const k of ['SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'PATH', 'Path', 'PATHEXT', 'HOME', 'USERPROFILE', 'ProgramFiles', 'ProgramData', 'EVANI_MAP_GRAMMARS']) if (process.env[k]) env[k] = process.env[k]
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}
// From source (the tests): Node strips the types itself, and this small hook finds "./file" as "./file.ts".
const TS_RESOLVE = `data:text/javascript,${encodeURIComponent("export async function resolve(s, c, n) { try { return await n(s, c) } catch (e) { if (!/^\\.\\.?\\//.test(s) || /\\.[cm]?[jt]s$/.test(s)) throw e; return n(s + '.ts', c) } }")}`
const TS_REGISTER = `data:text/javascript,${encodeURIComponent(`import { register } from 'node:module'; register(${JSON.stringify(TS_RESOLVE)})`)}`

/** The built app has the process as its own file next to the main one (electron.vite.config.ts: evaniMapProcess.js). */
export function defaultMapLaunch(): MapLaunch {
  if (typeof __dirname === 'string') return { command: process.execPath, flags: [], script: path.join(__dirname, 'evaniMapProcess.js'), env: mapEnv() }
  const here = path.dirname(fileURLToPath(import.meta.url))
  return { command: process.execPath, flags: ['--disable-warning=ExperimentalWarning', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--import', TS_REGISTER], script: path.join(here, 'evaniMapProcess.ts'), env: mapEnv() }
}

export const MAP_HEAP_MB = 1024
export const MAP_RSS_MB = 1536
export const MAP_IDLE_MS = 10 * 60_000

export function createMapClient(o: { launch?: () => MapLaunch; heapMb?: number; rssMb?: number; idleMs?: number; lowPriority?: boolean; log?: (line: string) => void } = {}): MapClient {
  const log = o.log ?? (() => undefined)
  const idleMs = o.idleMs ?? MAP_IDLE_MS
  let child: ChildProcess | null = null
  let nextId = 1
  let started = 0
  let stopped = false
  let busyUntil = 0 // a read under way keeps it from being called idle
  let idle: ReturnType<typeof setTimeout> | null = null
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  const listeners = new Set<(e: MapEvent) => void>()

  const failAll = (why: string): void => {
    for (const p of pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error(why))
    }
    pending.clear()
  }
  const rest = (): void => {
    if (idle) clearTimeout(idle)
    idle = setTimeout(() => {
      idle = null
      if (pending.size || Date.now() < busyUntil) return rest()
      // Its input closed: it closes its maps and ends by itself.
      try {
        child?.stdin?.end()
      } catch {
        // already gone
      }
      child = null
    }, idleMs)
    ;(idle as { unref?: () => void }).unref?.()
  }

  function start(): ChildProcess {
    const l = (o.launch ?? defaultMapLaunch)()
    started++
    const c = spawn(l.command, [...l.flags, `--max-old-space-size=${o.heapMb ?? MAP_HEAP_MB}`, l.script, `--rss-mb=${o.rssMb ?? MAP_RSS_MB}`], { env: l.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    // Below everything else on the PC: reading a project never slows the owner's work.
    try {
      if (c.pid && o.lowPriority !== false) os.setPriority(c.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
    } catch {
      // it runs at normal priority, still in short slices
    }
    let out = ''
    c.stdout?.setEncoding('utf8')
    c.stdout?.on('data', (chunk: string) => {
      out += chunk
      for (let nl = out.indexOf('\n'); nl >= 0; nl = out.indexOf('\n')) {
        const line = out.slice(0, nl)
        out = out.slice(nl + 1)
        let m: { id?: number; ok?: boolean; result?: unknown; error?: string; event?: string }
        try {
          m = JSON.parse(line)
        } catch {
          continue
        }
        if (m.event) {
          if (m.event === 'progress') busyUntil = Date.now() + 60_000
          for (const cb of listeners) {
            try {
              cb(m as MapEvent)
            } catch {
              // a listener's problem is its own
            }
          }
          continue
        }
        const p = typeof m.id === 'number' ? pending.get(m.id) : undefined
        if (!p) continue
        pending.delete(m.id as number)
        clearTimeout(p.timer)
        if (m.ok) p.resolve(m.result)
        else p.reject(new Error(m.error || 'the map could not answer'))
      }
    })
    let err = ''
    c.stderr?.setEncoding('utf8')
    c.stderr?.on('data', (chunk: string) => {
      if (err.length < 4000) err += chunk
    })
    const gone = (): void => {
      if (child === c) child = null
      if (err.trim()) log(`the map process said: ${err.trim().slice(-600)}`)
      failAll('the map process ended')
    }
    c.on('error', gone)
    c.on('exit', gone)
    c.stdin?.on('error', () => undefined)
    return c
  }

  return {
    request: <T>(op: string, body: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> => {
      if (stopped) return Promise.reject(new Error('the map is stopped'))
      return new Promise<T>((resolve, reject) => {
        try {
          child ??= start()
        } catch (e) {
          return reject(new Error(`the map process could not be started (${String((e as Error)?.message ?? e).slice(0, 120)})`))
        }
        const id = nextId++
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error('the map took too long to answer'))
        }, timeoutMs)
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
        try {
          child.stdin?.write(`${JSON.stringify({ ...body, id, op })}\n`)
        } catch (e) {
          pending.delete(id)
          clearTimeout(timer)
          return reject(new Error(String((e as Error)?.message ?? e)))
        }
        rest()
      })
    },
    onEvent: (cb) => {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
    running: () => !!child,
    pid: () => child?.pid ?? null,
    starts: () => started,
    stop: () => {
      stopped = true
      if (idle) clearTimeout(idle)
      const c = child
      child = null
      failAll('the map is stopped')
      try {
        c?.kill() // by its own PID: nothing else is touched
      } catch {
        // already gone
      }
    }
  }
}
