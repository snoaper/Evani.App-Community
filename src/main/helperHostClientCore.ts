// Evani.App's side of the helper host (src/main/helper-host/host.mjs; docs/helpers-survive-restarts.md): finding a
// host, talking to it, and a hosted helper's engine process as the Agent SDK (spawnClaudeCodeProcess) and the Codex
// runtime (a ChildProcess) expect it: stdin, stdout, stderr, pid, kill, 'exit'. Pure Node (no Electron), so tests
// drive it against a real host process with stand-in engines (tests/helperHost*.test.mjs).
//
// What the window does with a hosted helper:
//   start    the host starts the engine; this window is attached from its first event
//   attach   after a restart: what was missed after the last acknowledged event is replayed, then live
//   ack      how far this window got, so the next one replays from there; lagged (ACK_LAG_MS) so a crash just after a
//            line arrived still has it replayed (a line read twice is harmless; a line never read loses a report)
//   detach   the window goes (a restart): the helper keeps running; Stop and closing its input still end it, except
//            while Evani.App is leaving for a restart (setLeaving), when they only let go.

import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { PassThrough, Writable } from 'node:stream'

export const ACK_LAG_MS = 2_000
export const ACK_EVERY_MS = 1_000
export const REQUEST_MS = 15_000
// Taking a helper back after a restart: the host answers once it has replayed the helper's whole history, one helper at a
// time, and this window reads all of it before the answer. With six helpers of 5,000-21,000 events each that took 32 s
// on 2026-11-03 (05:36 UTC), past REQUEST_MS: the window gave up, called each live helper failed ("Claude Code process
// exited with code 1") and nothing answered their questions again. Only a closed connection or this long limit ends it.
export const ATTACH_MS = 10 * 60_000
// How many times a take-back that broke off (its engine still running) is tried before its engine is ended, so it
// carries on from its saved conversation as one copy (afterTakeBack).
export const TAKE_BACK_TRIES = 3

// A start this window gave up on (the host didn't answer in REQUEST_MS) may still be started by the host a moment later:
// on 2026-11-13 (ChimpDuty, 08:32) a resume's start waited 15 s behind the host's take-backs, the window called the helper
// failed ("Claude Code process exited with code 1"), and the host started its engine 7 s later anyway. Nobody was attached,
// so it sat idle for hours; the next restart took it back and wiped the helper's end. Such a start is withdrawn on the host
// (its `kill`, sent after the start on the same connection, so the host reads it after the start). A start the host
// refused (its own error) never started, so nothing is sent then.
export const withdrawnStart = (e: unknown): boolean => /did not answer start in time/i.test(String((e as Error)?.message ?? e))

export interface HostFile {
  pid: number
  version: string
  protocol: number
  endpoint: string
  token: string
  startedAt: number
  retiring?: boolean
}

export interface HostedRecord {
  id: string
  engine: string
  meta: Record<string, any>
  cwd: string
  pid: number
  hostPid: number
  state: 'starting' | 'running' | 'exited'
  startedAt: number
  endedAt?: number
  exit?: { code: number | null; signal: string | null }
  seq: number
  acked: number
  resumeId?: string
  attached: boolean
}

export function pidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

// The hosts' address files (<dir>/hosts/host-<pid>.json), newest first. Files of hosts that are gone are removed.
export function readHostFiles(dir: string): HostFile[] {
  const folder = path.join(dir, 'hosts')
  let names: string[] = []
  try {
    names = fs.readdirSync(folder).filter((n) => /^host-\d+\.json$/.test(n))
  } catch {
    return []
  }
  const out: HostFile[] = []
  for (const n of names) {
    try {
      const h = JSON.parse(fs.readFileSync(path.join(folder, n), 'utf8')) as HostFile
      if (pidAlive(h.pid)) out.push(h)
      else fs.rmSync(path.join(folder, n), { force: true })
    } catch {
      // Being written, or damaged: skipped.
    }
  }
  return out.sort((a, b) => b.startedAt - a.startedAt)
}

// The helpers a host had, as it saved them (<dir>/sessions/<id>/session.json): what the fallback reads when the host
// that ran them has gone.
export function readSavedSessions(dir: string): HostedRecord[] {
  const folder = path.join(dir, 'sessions')
  let names: string[] = []
  try {
    names = fs.readdirSync(folder)
  } catch {
    return []
  }
  const out: HostedRecord[] = []
  for (const n of names) {
    try {
      out.push(JSON.parse(fs.readFileSync(path.join(folder, n, 'session.json'), 'utf8')) as HostedRecord)
    } catch {
      // Not written yet, or removed meanwhile.
    }
  }
  return out
}

/** Running hosted sessions' engine programs, by run id (the computer queue's look by ancestry: helperHostRoots.ts). */
export function enginePidsByRun(records: readonly Pick<HostedRecord, 'pid' | 'state' | 'meta'>[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const r of records) {
    const runId = typeof r.meta?.runId === 'string' ? r.meta.runId : ''
    if (runId && r.state === 'running' && Number.isInteger(r.pid) && r.pid > 0) out.set(runId, r.pid)
  }
  return out
}

// Breakaway refused: the Rust shell's detached spawn says "Access is denied (os error 5)" (procown::win::spawn_outward).
export const isBreakawayRefusal = (message: string): boolean => /os error 5|access is denied|breakaway/i.test(message)

// How the host is started. On Windows, under the Evani Inference program when this build has it, so Task Manager shows an
// Evani name for it rather than only "Node.js" (docs/task-manager-names.md). Without it the host starts directly, as before.
export function hostStart(o: { node: string; args: readonly string[]; inference?: string | null }): { command: string; args: string[] } {
  if (o.inference) return { command: o.inference, args: ['--run', o.node, ...o.args] }
  return { command: o.node, args: [...o.args] }
}

// The ways to try to start the host, in order. When both programs have their evani-inference.exe copies (so Task Manager
// folds the host and its helpers under one entry) that comes first, then the programs under their own names, as before.
export function hostStarts(o: { node: { command: string; fallback?: string }; args: readonly string[]; inference?: { command: string; fallback?: string } | null }): { command: string; args: string[]; named: boolean }[] {
  const plain = { ...hostStart({ node: o.node.fallback ?? o.node.command, args: o.args, inference: o.inference ? (o.inference.fallback ?? o.inference.command) : null }), named: false }
  return o.node.fallback && o.inference?.fallback ? [{ ...hostStart({ node: o.node.command, args: o.args, inference: o.inference.command }), named: true }, plain] : [plain]
}

// Which host file belongs to the host just started: under the Evani Inference program the started process isn't the
// host, so it is the one of this version that wasn't there before the start.
export function startedHost(hosts: readonly HostFile[], o: { pid: number | undefined; before: ReadonlySet<number>; version: string }): HostFile | undefined {
  return hosts.find((h) => h.pid === o.pid) ?? hosts.find((h) => !o.before.has(h.pid) && h.version === o.version)
}

// A program inside Evani.App's install folder (`roots`), copied into `bin` once (by size and date), so a running helper
// never holds the install folder while an update replaces it. Anything else runs where it is.
export function stableProgram(file: string, o: { roots: string[]; bin: string; log?: (line: string) => void }): string {
  try {
    const roots = o.roots.filter(Boolean).map((r) => path.resolve(r).toLowerCase().replace(/[\\/]+$/, '') + path.sep)
    const abs = path.resolve(file)
    if (!roots.some((r) => abs.toLowerCase().startsWith(r))) return file
    if (process.platform === 'win32' && !/\.exe$/i.test(abs)) return file
    const st = fs.statSync(abs)
    const ext = path.extname(abs)
    const copy = path.join(o.bin, `${path.basename(abs, ext)}-${st.size}-${Math.trunc(st.mtimeMs)}${ext}`)
    if (fs.existsSync(copy) && fs.statSync(copy).size === st.size) return copy
    fs.mkdirSync(o.bin, { recursive: true })
    const tmp = `${copy}.${process.pid}.tmp`
    fs.copyFileSync(abs, tmp)
    if (process.platform !== 'win32') fs.chmodSync(tmp, 0o755)
    fs.renameSync(tmp, copy)
    return copy
  } catch (e) {
    o.log?.(`couldn't copy ${file} out of the install folder (${(e as Error).message}); it runs from there`)
    return file
  }
}

type RunFacts = { endedAt?: number; endedHow?: string; archived?: unknown; paused?: boolean; end?: { kind?: string } }

// What to do with one helper a host still has, after a restart. newer: another engine of the same run started after
// this one (that one carries the run on now). replaced: a later worker carries the run's job on (src/shared/carriedOn.ts
// replacedBy), so this engine is a leftover: never taken back beside it (two workers never work one job), and its run's
// recorded end is kept. An engine that started after its run's own end (a start the window gave up on: withdrawnStart)
// never belonged to a turn of it either. 2026-11-13 (ChimpDuty): such an idle engine was taken back after a restart, the
// take-back wiped its run's end, and the replaced helper raised "a helper needs help" every 10 minutes for hours.
export function decideHosted(rec: HostedRecord, run: RunFacts | undefined, newer = false, replaced = false): 'reattach' | 'end' | 'forget' | 'skip' {
  if (rec.attached) return 'skip'
  if (rec.state === 'exited') {
    if (rec.acked >= rec.seq || !run || newer || replaced) return 'forget'
    // Its unread end is taken back only for a run still waiting for it (working, or cut off by the close). A run that
    // already ended keeps its own end: on 2026-11-03 (05:36 UTC) 15 helpers that had reported and merged hours before
    // were marked failed again, because older copies' unread exits were replayed over their records.
    if (run.endedAt && run.endedHow !== 'interrupted') return 'forget'
    return 'reattach'
  }
  if (!run || run.archived || run.end?.kind === 'stopped' || replaced) return 'end'
  if (run.endedAt && run.endedHow !== 'interrupted' && (rec.startedAt ?? 0) > run.endedAt) return 'end'
  return 'reattach'
}

// After a take-back's session ends: what its run's end is. broke: the link to the engine broke (the attach was refused
// or timed out, or the connection closed) without the engine's own end. Its engine still running: it is taken back again
// (working all the while), and past TAKE_BACK_TRIES its engine is ended, so the usual resume carries it on as one copy.
// Otherwise the run ends as the session said.
export function afterTakeBack(o: { broke: boolean; stopped: boolean; engineAlive: boolean; attempt: number }): 'end' | 'again' | 'end-engine' {
  if (!o.broke || o.stopped || !o.engineAlive) return 'end'
  return o.attempt < TAKE_BACK_TRIES ? 'again' : 'end-engine'
}

// The newest engine start of each run among the host's records (an older copy's unread end isn't the run's end).
export function newestStartByRun(records: readonly Pick<HostedRecord, 'startedAt' | 'meta'>[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const r of records) {
    const runId = String(r.meta?.runId ?? '')
    if (runId && (out.get(runId) ?? -1) < (r.startedAt ?? 0)) out.set(runId, r.startedAt ?? 0)
  }
  return out
}

// After a restart, before any window has taken them back: the runs whose engine still runs on a live host (their saved
// records: the host's process and the engine's are both there). Those runs are working, whatever the activity log says.
export function keptRunsOf(records: readonly HostedRecord[], alive: (pid: number) => boolean = pidAlive): { runId: string; projectId: string; sid: string }[] {
  const out = new Map<string, { runId: string; projectId: string; sid: string; at: number }>()
  for (const rec of records) {
    const runId = String(rec.meta?.runId ?? '')
    const projectId = String(rec.meta?.projectId ?? '')
    if (!runId || !projectId || rec.state === 'exited' || !alive(rec.hostPid) || !alive(rec.pid)) continue
    const at = rec.startedAt ?? 0
    if ((out.get(runId)?.at ?? -1) < at) out.set(runId, { runId, projectId, sid: rec.id, at })
  }
  return [...out.values()].map(({ at: _at, ...k }) => k)
}

export interface ReattachAllDeps {
  dir: string
  version: string // this build's host version: older hosts are told to retire
  connect(h: HostFile): Promise<HostConnection>
  run(projectId: string, runId: string): RunFacts | undefined
  // A later worker carries this run's job on (decideHosted's `replaced`).
  replaced?(projectId: string, runId: string): boolean
  projectExists(projectId: string): boolean
  taken(sid: string): boolean // already handled by this window
  reattach(projectId: string, runId: string, conn: HostConnection, rec: HostedRecord): Promise<boolean>
  carryOn(projectId: string, runId: string, rec: HostedRecord): Promise<void>
  log(line: string): void
}

// After a restart: take back every helper the hosts kept, and carry on, from its saved conversation, each one whose
// host has gone (its saved record says it was running; its host's process isn't there). Returns what it did.
export async function reattachAll(d: ReattachAllDeps): Promise<{ reattached: string[]; ended: string[]; carriedOn: string[] }> {
  const out = { reattached: [] as string[], ended: [] as string[], carriedOn: [] as string[] }
  const seen = new Set<string>()
  let newest = new Map<string, number>()
  try {
    newest = newestStartByRun(readSavedSessions(d.dir))
  } catch {
    // No records to compare: each is judged alone.
  }
  for (const h of readHostFiles(d.dir)) {
    let c: HostConnection
    try {
      c = await d.connect(h)
    } catch (e) {
      d.log(`couldn't reach the host ${h.pid}: ${(e as Error).message}`)
      continue
    }
    if (h.version !== d.version && !h.retiring) c.request('retire').catch(() => {})
    let list: HostedRecord[] = []
    try {
      list = await c.list()
    } catch {
      continue
    }
    for (const rec of list) {
      seen.add(rec.id)
      if (d.taken(rec.id)) continue
      const projectId = String(rec.meta?.projectId ?? '')
      const runId = String(rec.meta?.runId ?? '')
      const what = decideHosted(rec, projectId && runId ? d.run(projectId, runId) : undefined, (rec.startedAt ?? 0) < (newest.get(runId) ?? -1), !!(projectId && runId && d.replaced?.(projectId, runId)))
      if (what === 'forget') void c.request('forget', { sid: rec.id }).catch(() => {})
      else if (what === 'end') {
        void c.request('kill', { sid: rec.id }).catch(() => {})
        out.ended.push(rec.id)
        d.log(`hand-back: ${rec.id} (project ${projectId}, run ${runId}) not taken back: its run had ended, so the host was told to end it`)
      } else if (what === 'reattach') {
        try {
          if (await d.reattach(projectId, runId, c, rec)) out.reattached.push(rec.id)
        } catch (e) {
          d.log(`couldn't take back ${rec.id}: ${(e as Error).message}`)
        }
      }
    }
  }
  for (const rec of readSavedSessions(d.dir)) {
    if (seen.has(rec.id) || pidAlive(rec.hostPid)) continue
    const projectId = String(rec.meta?.projectId ?? '')
    const runId = String(rec.meta?.runId ?? '')
    const run = projectId && runId ? d.run(projectId, runId) : undefined
    // A run a later worker carries on is never carried on again from its own conversation (decideHosted's `replaced`).
    if (rec.state !== 'exited' && run && !run.archived && run.end?.kind !== 'stopped' && !d.replaced?.(projectId, runId) && d.projectExists(projectId)) {
      try {
        await d.carryOn(projectId, runId, rec)
        out.carriedOn.push(rec.id)
        d.log(`hand-back: ${rec.id} (project ${projectId}, run ${runId}) its host had gone; carried on from its saved conversation`)
      } catch (e) {
        d.log(`${runId}: couldn't carry on from its saved conversation (${(e as Error).message}); the usual resume picks it up`)
      }
    }
    try {
      fs.rmSync(path.join(d.dir, 'sessions', rec.id), { recursive: true, force: true })
    } catch {
      // Removed next time.
    }
  }
  return out
}

type Listener = (m: any) => void

// One connection to one host, shared by every helper this window has on it.
export class HostConnection extends EventEmitter {
  readonly host: HostFile
  private socket: net.Socket
  private seq = 0
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()
  private sessions = new Map<string, Listener>()
  closed = false
  info: any = null

  private constructor(host: HostFile, socket: net.Socket) {
    super()
    this.host = host
    this.socket = socket
  }

  static connect(host: HostFile, o: { timeoutMs?: number } = {}): Promise<HostConnection> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(host.endpoint)
      const c = new HostConnection(host, socket)
      let done = false
      const fail = (e: Error) => {
        if (done) return
        done = true
        socket.destroy()
        reject(e)
      }
      const timer = setTimeout(() => fail(new Error('The helper host did not answer.')), o.timeoutMs ?? 5_000)
      socket.on('error', (e) => fail(e))
      socket.on('connect', () => socket.write(`${JSON.stringify({ t: 'hello', token: host.token, client: { pid: process.pid } })}\n`))
      let buf = ''
      socket.setEncoding('utf8')
      socket.on('data', (chunk: string) => {
        buf += chunk
        let i
        while ((i = buf.indexOf('\n')) >= 0) {
          if (i > 64 * 1024 * 1024) return socket.destroy(new Error('Oversized helper host reply.'))
          const line = buf.slice(0, i)
          buf = buf.slice(i + 1)
          if (!line) continue
          let m: any
          try {
            m = JSON.parse(line)
          } catch {
            continue
          }
          if (!done) {
            if (m.t === 'welcome') {
              done = true
              clearTimeout(timer)
              c.info = m.host
              resolve(c)
            }
            continue
          }
          c.message(m)
        }
        if (buf.length > 64 * 1024 * 1024) socket.destroy(new Error('Oversized helper host reply.'))
      })
      socket.on('close', () => {
        clearTimeout(timer)
        if (!done) return fail(new Error('The helper host closed the connection.'))
        c.closed = true
        for (const w of c.waiting.values()) {
          clearTimeout(w.timer)
          w.reject(new Error('The helper host connection closed.'))
        }
        c.waiting.clear()
        for (const l of c.sessions.values()) l({ t: 'lost' })
        c.emit('close')
      })
    })
  }

  private message(m: any): void {
    if (m.t === 'res') {
      const w = this.waiting.get(m.id)
      if (!w) return
      this.waiting.delete(m.id)
      clearTimeout(w.timer)
      if (m.ok) w.resolve(m)
      else w.reject(new Error(String(m.error ?? 'The helper host refused.')))
      return
    }
    if (typeof m.sid === 'string') this.sessions.get(m.sid)?.(m)
  }

  request(op: string, args: Record<string, unknown> = {}, timeoutMs = REQUEST_MS): Promise<any> {
    if (this.closed) return Promise.reject(new Error('The helper host connection is closed.'))
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        reject(new Error(`The helper host did not answer ${op} in time.`))
      }, timeoutMs)
      this.waiting.set(id, { resolve, reject, timer })
      this.socket.write(`${JSON.stringify({ t: 'req', id, op, ...args })}\n`)
    })
  }

  input(sid: string, line: string): void {
    if (!this.closed) this.socket.write(`${JSON.stringify({ t: 'in', sid, d: line })}\n`)
  }

  listen(sid: string, l: Listener): void {
    this.sessions.set(sid, l)
  }

  unlisten(sid: string): void {
    this.sessions.delete(sid)
  }

  list(): Promise<HostedRecord[]> {
    return this.request('list').then((r) => r.sessions as HostedRecord[])
  }

  close(): void {
    this.closed = true
    this.socket.end()
  }
}

// A replayed engine message, marked: `{"type":…}` becomes `{"type":…,"_evaniReplay":true}`. Control messages are
// left as they are (the SDK answers those itself), and so is anything that isn't one JSON object.
export function replayTagged(line: string): string {
  const t = line.trimEnd()
  if (!t.startsWith('{"type":"') || !t.endsWith('}') || t.startsWith('{"type":"control_') || t.startsWith('{"type":"keep_alive"')) return line
  return `${t.slice(0, -1)},"_evaniReplay":true}`
}

// While Evani.App is leaving for a restart, a hosted helper's Stop and end of input only let go of it.
let leaving = false
export function setLeaving(on: boolean): void {
  leaving = on
}
export const isLeaving = (): boolean => leaving

export interface HostedSpawn {
  command: string
  fallback?: string // the same program under its own name, for when a renamed copy is refused (inferenceCopiesCore.ts)
  args: string[]
  cwd?: string
  env?: Record<string, string | undefined>
}

export interface HostedStart {
  engine: string
  spawn: HostedSpawn
  meta: Record<string, unknown>
}

// A relay for one of Evani.App's own local addresses (host.mjs Relay): the address the engine is given, and its key.
export async function addRelay(conn: HostConnection, target: string, tokens: Record<string, string>): Promise<{ key: string; url: string }> {
  const r = await conn.request('relay-add', { target, tokens })
  return { key: String(r.key), url: String(r.url) }
}

// After a restart: the relay reaches where Evani.App listens now, with its tokens now (by the same names).
export function setRelay(conn: HostConnection, key: string, target: string, tokens: Record<string, string>): Promise<unknown> {
  return conn.request('relay-set', { key, target, tokens })
}

// An OpenAI helper's Codex is told two of Evani.App's local addresses: its guard (an environment variable, with its
// token) and its tools endpoint (in its -c settings; the token in another variable). Hosted, each becomes a relay, so
// after a restart they reach the guard and the endpoint where they listen now, with the run's new tokens. `names`: the
// variables (CODEX_GUARD_URL_ENV, CODEX_GUARD_TOKEN_ENV, CODEX_TOOLS_TOKEN_ENV).
export interface CodexAddressNames {
  guardUrl: string
  guardToken: string
  toolsToken: string
}
const LOCAL_ORIGIN = /http:\/\/127\.0\.0\.1:\d+/g
export async function relayCodexAddresses(conn: HostConnection, env: Record<string, string>, args: string[], names: CodexAddressNames): Promise<{ env: Record<string, string>; args: string[]; relays: Record<string, string> }> {
  const relays: Record<string, string> = {}
  const outEnv = { ...env }
  let outArgs = args
  if (env[names.guardUrl]) {
    const r = await addRelay(conn, env[names.guardUrl], { guard: env[names.guardToken] ?? '' })
    outEnv[names.guardUrl] = r.url
    relays.guard = r.key
  }
  // The tools endpoint: one local origin in its settings (its paths are kept).
  const origin = [...new Set(args.flatMap((a) => a.match(LOCAL_ORIGIN) ?? []))][0]
  if (origin) {
    const r = await addRelay(conn, origin, { tools: env[names.toolsToken] ?? '' })
    outArgs = args.map((a) => a.split(origin).join(r.url))
    relays.tools = r.key
  }
  return { env: outEnv, args: outArgs, relays }
}

// After a restart: its relays reach the guard and the tools endpoint set up for it now.
export async function repointCodexAddresses(conn: HostConnection, relays: Record<string, string> | undefined, env: Record<string, string>, args: string[], names: CodexAddressNames, sid?: string): Promise<number> {
  if (!relays?.guard || !env[names.guardUrl] || !env[names.guardToken]) throw Error('Could not reconnect the worker safety check.')
  const result = await conn.request('relay-set', { sid, key: relays.guard, target: env[names.guardUrl], tokens: { guard: env[names.guardToken] } })
  const origin = [...new Set(args.flatMap((a) => a.match(LOCAL_ORIGIN) ?? []))][0]
  if (relays?.tools && origin) await setRelay(conn, relays.tools, origin, { tools: env[names.toolsToken] ?? '' })
  // An older host has no evidence. Never spend live checks on its history.
  return Number.isSafeInteger(result.priorThrough) && result.priorThrough >= 0 ? result.priorThrough : Infinity
}

// A hosted helper's engine process, as a ChildProcess look-alike.
export class HostedProcess extends EventEmitter {
  readonly stdin: Writable
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  pid: number | undefined = undefined
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  killed = false
  readonly sid: string
  private conn: HostConnection
  private ready: Promise<void>
  private delivered: { s: number; at: number }[] = []
  private acked = 0
  private ackTimer: NodeJS.Timeout | null = null
  private finished = false
  private detached = false
  // Whether the engine's own end came (its exit event), as against the link breaking: an attach refused or timed out,
  // or the connection closed (brokeOff says which). A broken link isn't the helper ending (afterTakeBack).
  engineExited = false
  brokeOff: string | null = null
  replayDone = false
  // The highest event number this window has had.
  lastSeq = 0

  // Replayed engine messages carry `"_evaniReplay": true` (attach with tagReplay), so a reader can tell what it is
  // reading again (its own counters, time and queue notes count each message once).
  private tagReplay = false
  private priorThrough = 0
  private frame?: { s: number; d: string; checked?: string }

  // Only the host envelope around the line currently being read can establish history.
  // A marker in the worker's own JSON (or a delivery acknowledgement) has no authority.
  guardFrame() {
    const frame = this.frame
    if (!frame) return { prior: true, verified: false, remember: () => {} }
    const prior = !this.replayDone && frame.s <= this.priorThrough
    const digest = () => createHash('sha256').update(frame.d).digest('hex')
    return {
      prior,
      verified: prior && !!frame.checked && frame.checked === digest(),
      remember: () => {
        if (prior || this.detached || !frame.s) return
        void this.conn.request('guard-checked', { sid: this.sid, seq: frame.s, digest: digest() }).catch(() => {
          // A lost acknowledgement can never authorize a later replay.
        })
      }
    }
  }

  constructor(conn: HostConnection, sid: string, how: { start: HostedStart | Promise<HostedStart> } | { attach: { from: number | 'acked'; tagReplay?: boolean; timeoutMs?: number; priorThrough?: number } }) {
    super()
    this.conn = conn
    this.sid = sid
    if ('attach' in how) this.tagReplay = !!how.attach.tagReplay
    if ('attach' in how) this.priorThrough = how.attach.priorThrough ?? Infinity
    let pending = ''
    let started = false
    const queued: string[] = []
    // Once let go for a restart, nothing this window writes reaches the engine: a closing window's last answers (a
    // queued step refused as its hook is aborted, 2026-11-03 00:31:36) would land in a helper that carries on without it.
    // An unanswered question is asked again of the window that takes it back.
    const send = (line: string) => (this.detached ? undefined : started ? conn.input(sid, line) : void queued.push(line))
    this.stdin = new Writable({
      write: (chunk, _enc, cb) => {
        pending += chunk.toString()
        let i
        while ((i = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, i)
          pending = pending.slice(i + 1)
          if (line) send(line)
        }
        cb()
      },
      final: (cb) => {
        if (pending) send(pending)
        pending = ''
        void this.ready.then(() => this.endInput()).catch(() => {})
        cb()
      }
    })
    conn.listen(sid, (m) => this.onMessage(m))
    // A start may be prepared first (a relay set up for its environment: helperHost.ts).
    const go = 'start' in how
      ? Promise.resolve(how.start).then((st) => conn.request('start', { session: { id: sid, engine: st.engine, command: st.spawn.command, ...(st.spawn.fallback ? { fallback: st.spawn.fallback } : {}), args: st.spawn.args, cwd: st.spawn.cwd, env: st.spawn.env, meta: st.meta } }))
      : conn.request('attach', { sid, from: how.attach.from }, how.attach.timeoutMs ?? ATTACH_MS)
    this.ready = go.then(
      (r) => {
        if (typeof r.pid === 'number') this.pid = r.pid
        started = true
        for (const l of queued.splice(0)) conn.input(sid, l)
        this.emit('spawn')
      },
      (e: Error) => {
        // A take-back that failed: the host is told this window isn't there, so it doesn't send its questions to a window
        // that no longer reads them (they are asked again of the next one that attaches) and its orphan timer runs.
        if (!('start' in how)) conn.request('detach', { sid }).catch(() => {})
        // A start given up on is withdrawn, so a late engine never runs on with nobody attached (withdrawnStart).
        else if (withdrawnStart(e)) conn.request('kill', { sid }).catch(() => {})
        this.fail(e)
        throw e
      }
    )
    this.ready.catch(() => {})
    this.ackTimer = setInterval(() => this.ackNow(false), ACK_EVERY_MS)
    this.ackTimer.unref?.()
  }

  // Resolves once the host has started or attached it (rejects if it couldn't).
  whenReady(): Promise<void> {
    return this.ready
  }

  private onMessage(m: any): void {
    if (m.t === 'ev') {
      if (m.s > 0) {
        this.lastSeq = Math.max(this.lastSeq, m.s)
        this.delivered.push({ s: m.s, at: Date.now() })
      }
      if (m.k === 'o') {
        this.frame = m
        try {
          this.stdout.write(`${this.tagReplay && !this.replayDone ? replayTagged(String(m.d)) : m.d}\n`)
        } finally { this.frame = undefined }
      } else if (m.k === 'e') this.stderr.write(`${m.d}\n`)
      // A renamed copy was refused and the program started again under its own name: its new process id.
      else if (m.k === 'p' && typeof m.d === 'number') this.pid = m.d
      else if (m.k === 'x') {
        this.engineExited = true
        this.exited(m.d?.code ?? null, m.d?.signal ?? null)
      }
      return
    }
    if (m.t === 'replay-done') {
      this.replayDone = true
      this.emit('replay-done', m.s)
      return
    }
    if (m.t === 'detached') {
      // Another window took it: this one lets go without ending it.
      this.detached = true
      this.stopAcks()
      this.emit('detached', m.why)
      return
    }
    if (m.t === 'lost') {
      if (this.finished || this.detached || leaving) return
      this.stderr.write('The helper host stopped; this helper is picked back up from its saved conversation.\n')
      this.brokeOff = 'the connection to the helper host closed'
      this.exited(1, null, true)
    }
  }

  private exited(code: number | null, signal: NodeJS.Signals | null, lost = false): void {
    if (this.finished) return
    this.finished = true
    this.exitCode = code
    this.signalCode = signal
    // Its end is read: acknowledged at once (the lag protects lines still being handled, not the end itself).
    if (!lost) this.ackNow(true)
    this.stopAcks()
    this.stdout.end()
    this.stderr.end()
    this.conn.unlisten(this.sid)
    this.emit('exit', code, signal)
    this.emit('close', code, signal)
    if (lost) this.emit('lost')
  }

  private fail(e: Error): void {
    if (this.finished) return
    this.brokeOff = e.message
    this.emit('error', e)
    this.exited(1, null, true)
  }

  // Acknowledge what was delivered at least ACK_LAG_MS ago (all of it when `all`).
  ackNow(all: boolean): void {
    if (this.conn.closed || this.detached) return
    const before = Date.now() - ACK_LAG_MS
    let upTo = this.acked
    while (this.delivered.length && (all || this.delivered[0].at <= before)) upTo = Math.max(upTo, this.delivered.shift()!.s)
    if (upTo > this.acked) {
      this.acked = upTo
      this.conn.request('ack', { sid: this.sid, seq: upTo }).catch(() => {})
    }
  }

  private stopAcks(): void {
    if (this.ackTimer) clearInterval(this.ackTimer)
    this.ackTimer = null
  }

  private endInput(): void {
    if (leaving) return void this.letGo()
    this.conn.request('end-input', { sid: this.sid }).catch(() => {})
  }

  kill(_signal?: NodeJS.Signals | number): boolean {
    if (this.finished) return false
    if (leaving) {
      this.letGo()
      return false
    }
    this.killed = true
    this.conn.request('kill', { sid: this.sid }).catch(() => {})
    return true
  }

  // A restart: everything handled so far is acknowledged and the helper is left running on the host.
  letGo(): void {
    if (this.finished || this.detached) return
    this.ackNow(true)
    this.detached = true
    this.stopAcks()
    this.conn.request('detach', { sid: this.sid }).catch(() => {})
  }

  // ChildProcess look-alikes the callers touch.
  ref(): void {}
  unref(): void {}
}
