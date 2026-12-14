// Running a short command (mostly git) with limits, so a stuck or runaway one
// can't hold anything up or fill Evani.App's memory: a time limit, after which
// it and everything it started are ended (killTree.ts), and a cap on the
// output it can send back. It always settles, even if the stopping itself
// gets stuck.
// No Electron here, so tests run it in Node (tests/boundedRun.test.mjs).

import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { killTree } from './killTree'
import { limitTimer } from './limitTimerCore'
import { offThreadBounded } from './offThreadExecCore'

export interface BoundedOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs: number
  maxBytes?: number // stdout kept; past it the command is stopped (tooLong)
  maxErrBytes?: number // stderr kept (the rest is dropped, the command carries on)
  input?: string // sent on stdin (closed at once otherwise)
  signal?: AbortSignal // aborting it ends the command and everything it started at once (cancelled)
}

export interface BoundedResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  tooLong: boolean // stdout passed maxBytes: what fit is in stdout
  cancelled?: boolean // its signal was aborted: it was ended (or never started)
  error?: string // it couldn't start
}

export const DEFAULT_MAX_BYTES = 32 * 1024 * 1024
const DEFAULT_MAX_ERR_BYTES = 1024 * 1024

// Never rejects. Started from the command thread (offThreadExecCore.ts offThreadBounded, the same limits): on Windows a
// program's start holds the thread that makes it, 0.5 s to 5 s on a busy PC (21 Nov 2026, scripts/load-stall-check.mjs:
// git looks, the file register's, the antivirus check's). On this thread only when there is no worker.
export function runBounded(file: string, args: string[], o: BoundedOptions): Promise<BoundedResult> {
  const off = offThreadBounded(file, args, { cwd: o.cwd, env: o.env, timeoutMs: o.timeoutMs, maxBytes: o.maxBytes ?? DEFAULT_MAX_BYTES, maxErrBytes: o.maxErrBytes ?? DEFAULT_MAX_ERR_BYTES, input: o.input, signal: o.signal })
  if (off) return off.then(({ pid: _pid, ...r }) => r)
  return runBoundedHere(file, args, o)
}

// The same on this thread (no worker, or a caller that must: tests of the rules themselves).
export function runBoundedHere(file: string, args: string[], o: BoundedOptions): Promise<BoundedResult> {
  if (o.signal?.aborted) return Promise.resolve({ code: null, stdout: '', stderr: '', timedOut: false, tooLong: false, cancelled: true })
  return new Promise((resolve) => {
    const maxBytes = o.maxBytes ?? DEFAULT_MAX_BYTES
    const maxErr = o.maxErrBytes ?? DEFAULT_MAX_ERR_BYTES
    const out: Buffer[] = []
    const err: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let timedOut = false
    let tooLong = false
    let cancelled = false
    let settled = false
    let clearLimit: (() => void) | null = null
    let child: ChildProcess
    const finish = (code: number | null, error?: string) => {
      if (settled) return
      settled = true
      clearLimit?.()
      o.signal?.removeEventListener('abort', onAbort)
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut, tooLong, ...(cancelled ? { cancelled } : {}), ...(error ? { error } : {}) })
    }
    // End it and what it started; don't wait for it to say it's gone.
    const stop = () => {
      const pid = child.pid
      void killTree(pid).then(() => {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill()
        } catch {
          // Gone.
        }
      })
      finish(null)
    }
    const onAbort = () => {
      cancelled = true
      stop()
    }
    try {
      child = spawn(file, args, { cwd: o.cwd, env: o.env, windowsHide: true, stdio: [o.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
    } catch (e) {
      finish(null, (e as Error).message)
      return
    }
    child.stdout?.on('data', (d: Buffer) => {
      if (settled) return
      const room = maxBytes - outBytes
      if (d.length > room) {
        if (room > 0) out.push(d.subarray(0, room))
        outBytes = maxBytes
        tooLong = true
        stop()
        return
      }
      out.push(d)
      outBytes += d.length
    })
    child.stderr?.on('data', (d: Buffer) => {
      if (settled || errBytes >= maxErr) return
      const part = d.length > maxErr - errBytes ? d.subarray(0, maxErr - errBytes) : d
      err.push(part)
      errBytes += part.length
    })
    child.on('error', (e) => finish(null, e.message))
    child.on('close', (code) => finish(code))
    if (o.input !== undefined) {
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(o.input)
    }
    // A program that ended while this process was held up is read as it ended (limitTimerCore.ts), not as timed out.
    clearLimit = limitTimer(o.timeoutMs, () => {
      timedOut = true
      stop()
    })
    o.signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface GitTextOptions {
  env?: NodeJS.ProcessEnv
  pre?: string[] // git's own options, before the command (e.g. ['-c', 'core.quotePath=false'])
  timeoutMs?: number
  maxBytes?: number
  input?: string
  signal?: AbortSignal // aborting it stops git (and what it started) and rejects with the signal's reason
}

export const GIT_TIMEOUT_MS = 30_000

const sizeText = (bytes: number) => (bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} bytes`)

// `git <args>`'s output; rejects with a plain message when it fails, runs too
// long or prints too much.
export async function gitText(cwd: string, args: string[], o: GitTextOptions = {}): Promise<string> {
  const timeoutMs = o.timeoutMs ?? GIT_TIMEOUT_MS
  const maxBytes = o.maxBytes ?? DEFAULT_MAX_BYTES
  // From the command thread, like every bounded run (runBounded).
  const r = await runBounded('git', [...(o.pre ?? []), ...args], { cwd, env: o.env, timeoutMs, maxBytes, input: o.input, signal: o.signal })
  const what = `git ${args[0] ?? ''}`.trim()
  if (r.cancelled) throw o.signal?.reason instanceof Error ? o.signal.reason : new Error(`${what} was stopped.`)
  if (r.error) throw new Error(`${what} couldn't start (${r.error}).`)
  if (r.timedOut) throw new Error(`${what} took longer than ${Math.round(timeoutMs / 1000)} seconds, so it was stopped.`)
  if (r.tooLong) throw new Error(`${what} printed more than ${sizeText(maxBytes)}, so it was stopped.`)
  if (r.code !== 0) throw new Error(r.stderr.trim() || `${what} failed (${r.code})`)
  return r.stdout
}

// Never a prompt or a sign-in window: git, its credential helpers and ssh answer only from what they already hold.
export const NO_PROMPT_GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' } as const

export interface GitBytesOptions {
  cwd: string
  program?: string // the git program to run: 'git' from the PATH when left out (Project sync may name Git for Windows' own)
  env: NodeJS.ProcessEnv // the whole environment git gets (NO_PROMPT_GIT_ENV goes over it)
  input?: string | Buffer // sent on stdin (an empty stdin otherwise)
  maxBytes?: number // stdout kept (default 64 MB); past it git is stopped and the result says cut
  timeoutMs?: number // default 2 minutes; past it git is stopped and the code is 124
  // The output goes here a piece at a time, and is not kept (a big file). When it answers a promise, git's output
  // waits until that is done: nothing piles up in memory while a piece is being scanned.
  onData?: (chunk: Buffer) => void | Promise<void>
}
export interface GitBytesResult {
  code: number // git's exit code; 0 when cut; 124 timed out; 127 couldn't start
  out: Buffer
  err: string // stderr, at most 4000 characters
  cut: boolean // the output passed maxBytes: what fit is in `out`
}

// One hidden git process with binary input and output, bounded in time and output, its output optionally streamed
// with back-pressure (Project sync, syncFilesCore.ts). Never rejects.
export function gitBytes(args: string[], o: GitBytesOptions): Promise<GitBytesResult> {
  return new Promise((resolve) => {
    const max = o.maxBytes ?? 64 * 1024 * 1024
    const chunks: Buffer[] = []
    let size = 0
    let err = ''
    let cut = false
    let done = false
    let clearLimit = (): void => {}
    const finish = (code: number) => {
      if (done) return
      done = true
      clearLimit()
      resolve({ code, out: Buffer.concat(chunks), err: err.slice(0, 4000), cut })
    }
    let child: ChildProcess
    try {
      child = spawn(o.program || 'git', args, { cwd: o.cwd, env: { ...o.env, ...NO_PROMPT_GIT_ENV }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (e) {
      return resolve({ code: 127, out: Buffer.alloc(0), err: String((e as Error)?.message ?? e), cut: false })
    }
    // Pieces for `onData`, one at a time: while it is still taking one (its promise isn't done), git's output is
    // paused and whatever arrives anyway waits here (Node lets a program's output run on when the program ends).
    const queued: Buffer[] = []
    let taking = false
    let closedWith: number | null = null
    const hand = (): void => {
      while (!taking && queued.length) {
        let wait: void | Promise<void> = undefined
        try {
          wait = o.onData!(queued.shift()!)
        } catch {}
        if (wait && typeof wait.then === 'function') {
          taking = true
          child.stdout?.pause()
          const on = (): void => {
            taking = false
            hand()
            if (taking) return
            if (closedWith !== null) finish(closedWith)
            else child.stdout?.resume()
          }
          wait.then(on, on)
        }
      }
    }
    // A git that ended while this process was held up is read as it ended (limitTimerCore.ts), not as timed out.
    clearLimit = limitTimer(o.timeoutMs ?? 120_000, () => {
      err += '\ntimed out'
      try {
        child.kill()
      } catch {}
      finish(124)
    })
    child.stdout?.on('data', (c: Buffer) => {
      if (cut) return
      if (o.onData) {
        queued.push(c)
        if (taking) child.stdout?.pause()
        else hand()
        return
      }
      if (size + c.length > max) {
        chunks.push(c.subarray(0, max - size))
        size = max
        cut = true
        try {
          child.kill()
        } catch {}
        return
      }
      chunks.push(c)
      size += c.length
    })
    child.stderr?.on('data', (c: Buffer) => {
      if (err.length < 8000) err += c.toString('utf8')
    })
    child.on('error', (e) => {
      err += String(e?.message ?? e)
      finish(127)
    })
    child.on('close', (code) => {
      const end = cut ? 0 : (code ?? 1)
      // Every piece is taken before the result is given.
      if (taking || queued.length) closedWith = end
      else finish(end)
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(o.input ?? '')
  })
}

// Explicit process environment: no inherited Git configuration or executable
// overrides. The only guarded keys allowed by simple-git are our fixed read
// lock setting and a validated repository-discovery ceiling (also used by tests).
const SAFE_GIT_ENV = /^(path|systemroot|windir|comspec|pathext|home|userprofile|appdata|localappdata|temp|tmp|tmpdir|homedrive|homepath|lang|language|lc_[a-z_]+|systemdrive|programfiles|programfiles\(x86\)|programw6432|ssh_auth_sock|ssh_agent_pid)$/i
export function gitEnvironment(env: NodeJS.ProcessEnv = process.env, lockFree = false): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) if (SAFE_GIT_ENV.test(key) && value !== undefined) safe[key] = value
  const ceilings = Object.entries(env).filter(([key]) => key.toUpperCase() === 'GIT_CEILING_DIRECTORIES')
  if (ceilings.length) {
    const values = ceilings.map(([, value]) => value)
    if (new Set(values).size !== 1 || !values[0] || values[0].includes('\0') || values[0].split(path.delimiter).some(p => !p || !path.isAbsolute(p))) throw new Error('Invalid Git repository discovery ceiling; refusing to remove its confinement.')
    safe.GIT_CEILING_DIRECTORIES = values[0]
  }
  if (lockFree) safe.GIT_OPTIONAL_LOCKS = '0'
  return safe
}
