// Short commands started from a worker thread of their own, so starting them never holds up the main thread.
//
// On Windows, starting a program is synchronous: the main thread waits inside CreateProcess while Windows (and the
// virus scanner, which looks at every program start) makes the new process: 50 ms to almost a second each on the
// owner's busy PC. The shared file record (fileDeskCore.ts) starts a git command for most helper steps (which folder
// a file is in, its state, its diff), so with several helpers at work those starts added up to whole seconds of a
// stopped main thread (scripts/load-stall-check.mjs, 21 Nov 2026: 64 stalls of up to 0.9 s in four minutes, all inside
// child_process.spawn). Here the start, the wait and the output all happen on the worker; the main thread only posts a
// request and reads the answer.
//
//   offThreadExec(file, args, { cwd, input, timeoutMs, maxBuffer }) -> { code, stdout, stderr }   (never rejects)
//   offThreadBounded(file, args, { ..., signal })  a bounded run; aborting `signal` ends it and its tree at once
//
// One worker, made when first needed, unref'd (it never keeps Evani.App open) and made again if it stops; if it can't
// be made, the command is started here as before. The worker sees the main thread's environment as it is now
// (SHARE_ENV). Electron-free. Tests: tests/offThreadExec.test.mjs.

import { execFile } from 'node:child_process'
import { SHARE_ENV, Worker } from 'node:worker_threads'
import { KILL_TIMEOUT_MS } from './killTree'

export interface ExecResult { code: number; stdout: string; stderr: string }
export interface ExecOptions { cwd?: string; input?: string; timeoutMs?: number; maxBuffer?: number }

const WORKER_CODE = `
const { parentPort } = require('node:worker_threads')
const { execFile, spawn } = require('node:child_process')
const KILL_MS = ${KILL_TIMEOUT_MS} // killTree.ts's time limit on a taskkill
const running = new Map() // id -> stop(), for a run the main thread cancels ({ kind: 'stop', id })
// A bounded run (boundedRunCore.ts runBounded's rules, here): a time limit that ends it and everything it started,
// a cap on stdout that stops it, stderr kept up to its own cap.
function bounded(m) {
  const out = [], err = []
  let outBytes = 0, errBytes = 0, timedOut = false, tooLong = false, cancelled = false, settled = false, timer = null, child
  const finish = (code, error) => {
    if (settled) return
    settled = true
    running.delete(m.id)
    if (timer) clearTimeout(timer)
    parentPort.postMessage({ id: m.id, code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut, tooLong, ...(cancelled ? { cancelled } : {}), ...(error ? { error } : {}), ...(child && child.pid ? { pid: child.pid } : {}) })
  }
  const stop = () => {
    const pid = child && child.pid
    try {
      // The whole tree, with killTree.ts's time limit (this worker's code can't import it): a stuck taskkill is ended too.
      if (pid && process.platform === 'win32') execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: KILL_MS, killSignal: 'SIGKILL' }, () => {})
      else if (child) child.kill('SIGKILL')
    } catch {}
    finish(null)
  }
  try {
    child = spawn(m.file, m.args, { cwd: m.cwd, env: m.env || undefined, windowsHide: true, stdio: [m.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
  } catch (e) {
    finish(null, String((e && e.message) || e))
    return
  }
  // Below normal priority when asked (the freeze watch's census never competes with the owner for the CPU).
  if (m.lowPriority && child.pid) { try { const os = require('node:os'); os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL) } catch {} }
  child.stdout.on('data', (d) => {
    if (settled) return
    const room = m.maxBytes - outBytes
    if (d.length > room) { if (room > 0) out.push(d.subarray(0, room)); outBytes = m.maxBytes; tooLong = true; stop(); return }
    out.push(d); outBytes += d.length
  })
  child.stderr.on('data', (d) => {
    if (settled || errBytes >= m.maxErrBytes) return
    const part = d.length > m.maxErrBytes - errBytes ? d.subarray(0, m.maxErrBytes - errBytes) : d
    err.push(part); errBytes += part.length
  })
  child.on('error', (e) => finish(null, e.message))
  child.on('close', (code) => finish(code))
  if (m.input !== undefined && child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(m.input) }
  running.set(m.id, () => { cancelled = true; stop() })
  timer = setTimeout(() => { timedOut = true; stop() }, m.timeoutMs)
}
parentPort.on('message', (m) => {
  if (m.kind === 'stop') { const stop = running.get(m.id); if (stop) stop(); return }
  if (m.kind === 'bounded') return bounded(m)
  let child
  try {
    child = execFile(m.file, m.args, { cwd: m.cwd, windowsHide: true, timeout: m.timeoutMs, maxBuffer: m.maxBuffer, encoding: 'utf8' }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      const err = error && typeof error.code !== 'number' && !String(stderr || '') ? String(error.message || error) : ''
      parentPort.postMessage({ id: m.id, code, stdout: String(stdout || ''), stderr: String(stderr || '') || err })
    })
  } catch (e) {
    parentPort.postMessage({ id: m.id, code: 127, stdout: '', stderr: String((e && e.message) || e) })
    return
  }
  if (m.input !== undefined) {
    if (child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(m.input) }
  }
})
`

let worker: Worker | null = null
let broken = false
let nextId = 1
// Each command's answer (a plain one's or a bounded one's), and what it gets if the worker stops before answering.
type Answer = Omit<ExecResult, 'code'> & Partial<BoundedAnswer> & { code: number | null }
const waiting = new Map<number, (r: Answer) => void>()
const lost = new Map<number, (why: string) => Answer>()

// A bounded run's answer (boundedRunCore.ts BoundedResult's shape).
export interface BoundedAnswer { code: number | null; stdout: string; stderr: string; timedOut: boolean; tooLong: boolean; cancelled?: boolean; error?: string; pid?: number }
// signal: aborting it ends the run and everything it started (as its time limit does) and answers at once, cancelled.
export interface BoundedAsk { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; maxBytes: number; maxErrBytes: number; input?: string; lowPriority?: boolean; signal?: AbortSignal }

function workerOf(): Worker | null {
  if (worker || broken) return worker
  try {
    const w = new Worker(WORKER_CODE, { eval: true, env: SHARE_ENV })
    w.unref()
    w.on('message', (m: Answer & { id: number }) => {
      const done = waiting.get(m.id)
      if (!done) return
      waiting.delete(m.id)
      lost.delete(m.id)
      const { id: _id, ...answer } = m
      done(answer as Answer)
    })
    const gone = (why: string): void => {
      if (worker === w) worker = null
      // Whatever it was running is answered as failed; the next command makes a new worker.
      for (const [id, done] of waiting) {
        waiting.delete(id)
        const fail = lost.get(id)
        lost.delete(id)
        done(fail ? fail(why) : { code: 1, stdout: '', stderr: why })
      }
    }
    w.on('error', (e) => gone(`the command thread stopped: ${e.message}`))
    w.on('exit', () => gone('the command thread ended'))
    worker = w
  } catch {
    broken = true // no worker here: commands start on this thread, as before
  }
  return worker
}

function onThisThread(file: string, args: string[], o: ExecOptions): Promise<ExecResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof execFile>
    try {
      child = execFile(file, args, { cwd: o.cwd, windowsHide: true, timeout: o.timeoutMs ?? 30_000, maxBuffer: o.maxBuffer ?? 64 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? Number((error as { code?: unknown }).code) : 1) : 0
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      })
    } catch (e) {
      resolve({ code: 127, stdout: '', stderr: String((e as Error)?.message ?? e) })
      return
    }
    if (o.input !== undefined) {
      child.stdin?.on('error', () => {})
      child.stdin?.end(o.input)
    }
  })
}

export function offThreadExec(file: string, args: string[], o: ExecOptions = {}): Promise<ExecResult> {
  const w = workerOf()
  if (!w) return onThisThread(file, args, o)
  return new Promise((resolve) => {
    const id = nextId++
    // The worker is unref'd: while it runs a command it keeps the process alive, like a child process would.
    if (!waiting.size) w.ref()
    waiting.set(id, (r) => {
      if (!waiting.size) w.unref()
      resolve({ code: r.code ?? 1, stdout: r.stdout, stderr: r.stderr })
    })
    try {
      w.postMessage({ id, file, args, cwd: o.cwd, input: o.input, timeoutMs: o.timeoutMs ?? 30_000, maxBuffer: o.maxBuffer ?? 64 * 1024 * 1024 })
    } catch (e) {
      waiting.delete(id)
      if (!waiting.size) w.unref()
      resolve({ code: 127, stdout: '', stderr: String((e as Error)?.message ?? e) })
    }
  })
}

// A bounded run (boundedRunCore.ts runBounded) started from the worker: the start, the time limit (it and everything
// it started are ended), the output caps. null when there is no worker here: the caller runs it on this thread.
export function offThreadBounded(file: string, args: string[], o: BoundedAsk): Promise<BoundedAnswer> | null {
  const w = workerOf()
  if (!w) return null
  const signal = o.signal
  if (signal?.aborted) return Promise.resolve({ code: null, stdout: '', stderr: '', timedOut: false, tooLong: false, cancelled: true })
  return new Promise((resolve) => {
    const id = nextId++
    const onAbort = (): void => {
      // The worker ends it and its tree (its answer then finds nobody waiting); the caller hears at once.
      const done = waiting.get(id)
      if (!done) return
      try {
        w.postMessage({ kind: 'stop', id })
      } catch {
        // The worker is gone, and the run with it.
      }
      done({ code: null, stdout: '', stderr: '', timedOut: false, tooLong: false, cancelled: true })
      waiting.delete(id)
      lost.delete(id)
      if (!waiting.size) w.unref()
    }
    if (!waiting.size) w.ref()
    waiting.set(id, (r) => {
      signal?.removeEventListener('abort', onAbort)
      if (!waiting.size) w.unref()
      resolve({ code: r.code ?? null, stdout: r.stdout, stderr: r.stderr, timedOut: !!r.timedOut, tooLong: !!r.tooLong, ...(r.cancelled ? { cancelled: true } : {}), ...(r.error ? { error: r.error } : {}), ...(r.pid ? { pid: r.pid } : {}) })
    })
    lost.set(id, (why) => ({ code: null, stdout: '', stderr: '', timedOut: false, tooLong: false, error: why }))
    try {
      w.postMessage({ kind: 'bounded', id, file, args, cwd: o.cwd, env: o.env, input: o.input, timeoutMs: o.timeoutMs, maxBytes: o.maxBytes, maxErrBytes: o.maxErrBytes, lowPriority: !!o.lowPriority })
    } catch (e) {
      waiting.delete(id)
      lost.delete(id)
      if (!waiting.size) w.unref()
      resolve({ code: null, stdout: '', stderr: '', timedOut: false, tooLong: false, error: String((e as Error)?.message ?? e) })
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// Tests: end the worker (a new one is made by the next command).
export async function stopOffThreadExec(): Promise<void> {
  const w = worker
  worker = null
  broken = false
  if (w) await w.terminate()
}
