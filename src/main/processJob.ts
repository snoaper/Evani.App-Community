// Ties every provider session Evani.App starts (and everything it starts: MCP
// servers, shells, builds, headless browsers) to Evani.App, so a crash, a hang
// that ends in Task Manager, or a session that ends badly can't leave
// processes running with nobody watching.
//
// Two helpers, one protocol:
//   - evani-owner (rust-shell/procown; rust-shell/DECISIONS.md Stage 1b): the
//     app job and a session job per CLI, which each CLI joins before its first
//     instruction (evani-launch, procOwner.ts). Stop, Pause, admission, the
//     deny-list and the session log are its too. Windows and macOS.
//   - The PowerShell/C# helper (processJobCore.ts): the fallback when the owner
//     is missing or can't start, exactly today's behaviour (it adopts Claude
//     Code processes every 2 s). Windows only. The processes list then says
//     process safety is limited, and why (E11).
// If neither can start, Evani.App carries on as before.
//
// When a session ends while Evani.App stays open (a new conversation, Start
// again, a finished EVANI AI or App Studio call), what it left running is stopped
// after SESSION_END_GRACE_MS, except a dev server whose page is open in the
// Browser tab or App Studio (keepUrls) and what started it. What you started
// yourself is never touched. (The user's default, 2026-10-08; changeable in
// docs/roadmap-transformation.md decision 5.)
//
// No Electron here: index.ts starts it with the profile folder, and the tests
// run it in Node against a stand-in "Evani.App".

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import {
  GRACE_MS,
  HELPER_VERSION,
  SESSION_END_GRACE_MS,
  SWEEP_EVERY_MS,
  acceptedBy,
  closeCommand,
  helperEnv,
  helperScript,
  listeners,
  localPorts,
  parseHelperLine,
  type HelperLine
} from './processJobCore'

export type WorkJobState = 'off' | 'starting' | 'on' | 'failed' | 'ended'

export interface WorkJobStatus {
  pointer?: boolean // explicit native guardian capability, never inferred from version
  state: WorkJobState
  sessions: number // provider sessions tied to Evani.App so far
  processes: number // processes tied to it when they joined (the old helper only)
  error?: string
  mode?: 'owner' | 'helper' // which helper is (or was last) running
  limited?: string // plain words: why process safety is limited right now (no owner)
  appJob?: string | null // the owner's app job (Windows)
  workJob?: string | null // the shared work job worker sessions join, when the owner has one (smoothDesktop.ts)
}

export interface OwnerLaunch {
  owner: string // evani-owner
  launcher: string // evani-launch (procOwner.ts starts sessions through it)
  dataDir: string // its manifest, deny-list and session logs
}

export interface WorkJobOptions {
  dataDir: string // where the old helper's script is kept (Evani.App's profile folder)
  parentPid?: number // whose going ends the job (default: this process)
  names?: string[] // the old helper: the session programs to look for (default: claude.exe)
  sweepMs?: number
  graceMs?: number
  scanMs?: number // the look at the whole PC for heavy programs outside the jobs (0: never)
  log?: (line: string) => void
  onLine?: (line: HelperLine) => void
  startTimeoutMs?: number // no "ready" by then: given up (default 30 s; compiling takes a few)
  // After a session ends: how long before what it left running is stopped, and the
  // pages you're looking at (their local dev servers are kept). No keepUrls: nothing is stopped.
  endGraceMs?: number
  keepUrls?: () => string[]
  owner?: OwnerLaunch | null // evani-owner, when it was found
  ownerMissing?: string // why it wasn't (the warning's words)
  restartDelayMs?: number // the owner ended while Evani.App runs: started again after this (default 1 s)
}

let helper: ChildProcess | null = null
let status: WorkJobStatus = { state: 'off', sessions: 0, processes: 0 }
// Others listening to what the helper says (the process manager, procManager.ts).
const lineListeners = new Set<(line: HelperLine) => void>()
// Answers awaited by request id (the owner's new commands).
const waiters = new Map<string, (line: HelperLine | null) => void>()
let reqSeq = 0
let quitting = false
let restarts: number[] = []

export function onWorkJobLine(listener: (line: HelperLine) => void): () => void {
  lineListeners.add(listener)
  return () => lineListeners.delete(listener)
}

// Tell the helper something (procManager.ts: kill, killorphan, verify). False when it isn't running.
export function sendWorkJob(command: string): boolean {
  if (status.state !== 'on' || !helper?.stdin?.writable || /[\r\n]/.test(command)) return false
  helper.stdin.write(`${command}\n`)
  return true
}

export const workJobStatus = (): WorkJobStatus => ({ ...status })

// The owner is running: sessions can start owned.
export const ownerOn = (): boolean => status.state === 'on' && status.mode === 'owner'

// A fresh request id for an owner command.
export const nextRequest = (): string => `q${(++reqSeq).toString(36)}`

// Send a command and wait for its answer (the line carrying `req`), or null
// when the owner isn't running or doesn't answer in time.
export function askWorkJob(command: string, req: string, timeoutMs: number): Promise<HelperLine | null> {
  if (!ownerOn() || !sendWorkJob(command)) return Promise.resolve(null)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiters.delete(req)
      resolve(null)
    }, timeoutMs)
    timer.unref?.()
    waiters.set(req, (line) => {
      clearTimeout(timer)
      waiters.delete(req)
      resolve(line)
    })
  })
}

function answerWaiters(line: HelperLine | null): void {
  if (line) {
    const req = (line as { req?: string }).req
    if (req && waiters.has(req)) waiters.get(req)!(line)
    return
  }
  for (const w of [...waiters.values()]) w(null)
}

// `netstat -ano`'s text (with a time limit; empty on failure).
function netstatText(): Promise<string> {
  return new Promise((resolve) => {
    execFile('netstat', ['-ano'], { windowsHide: true, timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve(err ? '' : String(stdout)))
  })
}

// A short connection to a local port (IPv4, then IPv6), so the server's side of it shows in netstat; null if nothing answers.
function probe(port: number): Promise<{ port: number; local: number; socket: net.Socket } | null> {
  const once = (host: string) => new Promise<{ port: number; local: number; socket: net.Socket } | null>((resolve) => {
    const socket = net.connect({ host, port })
    const done = (v: { port: number; local: number; socket: net.Socket } | null) => { clearTimeout(t); if (!v) socket.destroy(); resolve(v) }
    const t = setTimeout(() => done(null), 1500)
    socket.once('connect', () => done({ port, local: socket.localPort ?? 0, socket }))
    socket.once('error', () => done(null))
  })
  return once('127.0.0.1').then((v) => v ?? once('::1'))
}

type Probed = { port: number; local: number; socket: net.Socket }
/** What portOwners asks of the machine; tests replace it (a probe that misses the first time). */
export type PortOwnerDeps = { netstat: () => Promise<string>; probe: (port: number) => Promise<Probed | null>; sleep: (ms: number) => Promise<void> }
const realDeps: PortOwnerDeps = { netstat: netstatText, probe, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) }
const PROBE_TRIES = 4
const PROBE_BACKOFF_MS = 150

/**
 * Which process listens on each kept local port, and which ports stayed unknown. Netstat's listening lines first; for a
 * port they leave out (a Windows whose listener table is incomplete), the server side of a short connection to it. A probe
 * that misses (a busy PC) is tried again a few times with a growing pause, only for the ports still unknown, so the
 * common case costs one netstat. A port still unknown after that is reported in `unresolved`, never taken as "not
 * listening": callers keep what they are unsure about. (Also helperLeftovers.ts.)
 */
export async function portOwnersChecked(ports: readonly number[], deps: PortOwnerDeps = realDeps, tries = PROBE_TRIES): Promise<{ owners: Map<number, number[]>; unresolved: number[] }> {
  if (process.platform !== 'win32' && deps === realDeps) return { owners: new Map(), unresolved: [] }
  const owners = listeners(await deps.netstat())
  let missing = ports.filter((p) => !owners.get(p)?.length)
  for (let attempt = 0; attempt < tries && missing.length; attempt++) {
    if (attempt) await deps.sleep(PROBE_BACKOFF_MS * attempt)
    const probes = (await Promise.all(missing.map((p) => deps.probe(p)))).filter((x): x is Probed => !!x && x.local > 0)
    if (!probes.length) continue
    try {
      const text = await deps.netstat()
      for (const p of probes) {
        const pid = acceptedBy(text, p.port, p.local)
        if (pid && pid !== process.pid) owners.set(p.port, [pid])
      }
    } finally {
      for (const p of probes) p.socket.destroy()
    }
    missing = ports.filter((p) => !owners.get(p)?.length)
  }
  return { owners, unresolved: missing }
}

// The owners alone (empty on failure). (Also the session-end sweep below.)
export async function portOwners(ports: readonly number[]): Promise<Map<number, number[]>> {
  return (await portOwnersChecked(ports)).owners
}

// A session ended: once its grace is over, stop what it left running, keeping the
// dev servers of pages you have open (and what started them).
function afterSessionEnd(pid: number, o: WorkJobOptions, send: (line: string) => void): void {
  if (!o.keepUrls) return
  const timer = setTimeout(async () => {
    let keep: number[] = []
    try {
      const ports = localPorts(o.keepUrls!())
      if (ports.length) {
        const owners = await portOwners(ports)
        keep = ports.flatMap((p) => owners.get(p) ?? [])
      }
    } catch {
      // Nothing known to keep.
    }
    send(closeCommand(pid, keep))
  }, o.endGraceMs ?? SESSION_END_GRACE_MS)
  timer.unref?.()
}

const powershell = () => path.join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

// The old helper's script, written once per version into the profile folder.
function scriptFile(dataDir: string): string {
  const dir = path.join(dataDir, 'helpers')
  const file = path.join(dir, `work-job-v${HELPER_VERSION}.ps1`)
  const text = helperScript()
  let current = ''
  try {
    current = fs.readFileSync(file, 'utf8')
  } catch {
    // Not written yet.
  }
  if (current !== text) {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(`${file}.tmp`, text, 'utf8')
    fs.renameSync(`${file}.tmp`, file)
  }
  return file
}

const limitedWords = (why: string) => `Process safety is limited: ${why}. Sessions are tied to Evani.App the older way (looked for every 2 seconds), and the safety list is off.`

// Start the owner (or, failing that, the old helper). Resolves once one is
// ready, or neither could start: Evani.App carries on either way.
export async function startWorkJob(o: WorkJobOptions): Promise<WorkJobStatus> {
  if (helper) return workJobStatus()
  quitting = false
  if (o.owner) {
    const s = await run(o, 'owner')
    if (s.state === 'on') return s
    const why = `Evani.App's process helper couldn't start (${s.error ?? 'no answer'})`
    if (process.platform !== 'win32') {
      status = { ...status, limited: `${why}. Sessions run as before, without their own process groups.` }
      return workJobStatus()
    }
    if (helper) stopWorkJob()
    status = { state: 'off', sessions: 0, processes: 0 }
    const h = await run(o, 'helper')
    status = { ...status, limited: limitedWords(why.replace(/^Evani\.App's process helper/, 'the process helper')) }
    return { ...h, limited: status.limited }
  }
  if (process.platform !== 'win32') return workJobStatus()
  const h = await run(o, 'helper')
  status = { ...status, limited: limitedWords(o.ownerMissing || 'the process helper is missing from this copy of Evani.App') }
  return { ...h, limited: status.limited }
}

function spawnHelper(o: WorkJobOptions, mode: 'owner' | 'helper'): ChildProcess {
  const parentPid = o.parentPid ?? process.pid
  const env = helperEnv(process.env, { parentPid, names: o.names, sweepMs: o.sweepMs ?? SWEEP_EVERY_MS, graceMs: o.graceMs ?? GRACE_MS, scanMs: o.scanMs })
  if (mode === 'owner') {
    const scan = Math.trunc(o.scanMs ?? 5000)
    return spawn(o.owner!.owner, ['--app', String(parentPid), '--data', o.owner!.dataDir, '--scan-ms', String(scan <= 0 ? 0 : Math.max(1000, scan))], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
  }
  return spawn(powershell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile(o.dataDir)], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
}

function run(o: WorkJobOptions, mode: 'owner' | 'helper'): Promise<WorkJobStatus> {
  const log = o.log ?? (() => {})
  status = { ...status, state: 'starting', mode, error: undefined }
  return new Promise((resolve) => {
    let settled = false
    const settle = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(workJobStatus())
    }
    const fail = (error: string) => {
      status = { ...status, state: 'failed', error }
      log(`Work processes can't be tied to Evani.App${mode === 'owner' ? ' by its process helper' : ''}: ${error}`)
      settle()
    }
    let child: ChildProcess
    try {
      child = spawnHelper(o, mode)
    } catch (e) {
      return fail((e as Error).message)
    }
    helper = child
    const timer = setTimeout(() => {
      if (status.state === 'starting' && helper === child) {
        fail('the helper took too long to start')
        stopWorkJob()
      }
    }, o.startTimeoutMs ?? 30_000)
    timer.unref?.()
    let buffer = ''
    let oversizedLine = false
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if(oversizedLine){const end=chunk.indexOf('\n');if(end<0)return;chunk=chunk.slice(end+1);oversizedLine=false}
      buffer += chunk
      let nl: number
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const raw = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if(raw.length>12*1024*1024)continue
        if (!raw) continue
        if (helper !== child) return
        const line = parseHelperLine(raw)
        // Native captures are private RPC replies, never process-log/broadcast data.
        if(line.kind==='pointer'){answerWaiters(line);continue}
        o.onLine?.(line)
        for (const l of lineListeners) {
          try {
            l(line)
          } catch {
            // A listener's problem isn't the helper's.
          }
        }
        answerWaiters(line)
        switch (line.kind) {
          case 'ready':
            status = { ...status, state: 'on', ...(mode === 'owner' ? { limited: undefined } : {}) }
            log(mode === 'owner' ? 'Provider sessions now start inside Evani.App’s own jobs (they and all they start end with it).' : 'Claude Code sessions are now tied to Evani.App (they end with it).')
            settle()
            break
          case 'hello':
            status = { ...status, pointer:line.info.pointer===true, appJob: line.info.appJob, workJob: line.info.smooth ? line.info.workJob : null }
            for (const p of line.info.problems) log(`Process helper: ${p}`)
            break
          case 'reaped':
            if (line.ended > 0) log(`Ended ${line.ended} process${line.ended === 1 ? '' : 'es'} the last run of Evani.App left running.`)
            break
          case 'root':
            status = { ...status, sessions: status.sessions + 1 }
            break
          case 'warn':
            log(`Process helper: ${line.text}`)
            break
          case 'adopted':
            status = { ...status, sessions: status.sessions + 1, processes: status.processes + Math.max(0, line.count) }
            log(`Tied a Claude Code session (process ${line.pid}, ${line.count} process${line.count === 1 ? '' : 'es'}) to Evani.App.`)
            break
          case 'fail':
            fail(line.what)
            break
          case 'skipped':
            log(`Couldn't tie process ${line.pid} to Evani.App (Windows error ${line.code}).`)
            break
          case 'ended':
            if (line.left > 0) afterSessionEnd(line.pid, o, (cmd) => helper === child && child.stdin?.writable && child.stdin.write(`${cmd}\n`))
            break
          case 'closed':
            if (line.stopped > 0)
              log(`A finished session had left ${line.stopped} process${line.stopped === 1 ? '' : 'es'} running: stopped${line.kept ? ` (kept ${line.kept} serving a page you have open)` : ''}.`)
            break
          case 'error':
            log(`Tying processes to Evani.App: ${line.message}`)
            break
        }
      }
      if(buffer.length>12*1024*1024){buffer='';oversizedLine=true}
    })
    // Kept short: the helper's own noise isn't interesting unless it failed.
    let stderr = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (d: string) => {
      if (stderr.length < 2000) stderr += d
    })
    child.on('error', (e) => fail(e.message))
    child.on('exit', (code) => {
      // A helper already let go (stopWorkJob) says nothing more.
      if (helper !== child) return
      helper = null
      answerWaiters(null)
      if (status.state === 'starting') fail(`the helper stopped (exit code ${code})${stderr.trim() ? `: ${stderr.trim().slice(0, 300)}` : ''}`)
      else if (status.state === 'on') {
        status = { ...status, state: 'ended' }
        if (mode === 'owner' && !quitting) restartOwner(o, code)
        else log(`The process helper stopped (exit code ${code}); new sessions aren't tied to Evani.App until it restarts.`)
      }
    })
    child.stdin?.on('error', () => {})
  })
}

// The owner ended while Evani.App runs. Nothing it owned has ended: Evani.App
// holds the app job, the launchers hold the session jobs (E2). A new owner
// opens them again by name and takes the sessions back from its manifest. At
// most three times in ten minutes; then the old helper, with the warning.
function restartOwner(o: WorkJobOptions, code: number | null): void {
  const log = o.log ?? (() => {})
  const now = Date.now()
  restarts = restarts.filter((t) => now - t < 10 * 60_000)
  if (restarts.length >= 3) {
    log(`The process helper keeps stopping (exit code ${code}); using the older way of tying sessions to Evani.App.`)
    void startWorkJob({ ...o, owner: null, ownerMissing: 'the process helper kept stopping' })
    return
  }
  restarts.push(now)
  log(`The process helper stopped (exit code ${code}); starting it again. Your sessions keep running.`)
  const t = setTimeout(() => {
    if (!helper && !quitting) void startWorkJob(o)
  }, o.restartDelayMs ?? 1000)
  t.unref?.()
}

// A session just started: look now rather than at the next sweep.
export function sweepWorkJob(): void {
  if (status.state !== 'on' || !helper?.stdin?.writable) return
  helper.stdin.write('sweep\n')
}

// Evani.App is quitting: the owner stops every session (each CLI gets its few
// seconds to finish), then exits. Whatever it hasn't ended by the time
// Evani.App's process is gone, Windows ends with the app job (E9).
export function quitWorkJob(): void {
  quitting = true
  if (status.mode !== 'owner' || !helper?.stdin?.writable) return
  try {
    helper.stdin.write('quit\n')
  } catch {
    // Gone already.
  }
}

// End the helper. The old one: closing it ends the job (whatever is still in it
// is stopped after its few seconds' grace). The owner: with Evani.App still
// running it leaves the sessions to the next owner (they stay in their jobs).
export function stopWorkJob(): void {
  const h = helper
  if (!h) return
  // Let go of it now: a new one can start straight away, while this one finishes.
  helper = null
  answerWaiters(null)
  status = { ...status, state: 'off' }
  try {
    h.stdin?.end()
  } catch {
    // Gone already.
  }
}
