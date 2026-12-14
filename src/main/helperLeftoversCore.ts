// Shut down, not in use: what a finished helper left running is stopped (the owner's request of 2026-10-31,
// d1e6d59c: "when a helper finishes, anything that it's started up that's no longer needed, or that it hasn't handed
// over, in terms of a process, it should shut down ... to reduce computer resource usage"). Rule: SAFE-15 (the Evani
// Bible, src/shared/bible/safety.ts).
//
// Why this is needed: Evani.App's own work job (processJob.ts) already stops what a session it runs itself left behind,
// keeping the server of a page still open. Helpers now run on the helper host (helperHost.ts), outside that job, so a
// dev server, watcher or background test run a helper started kept running after the helper finished, with nothing
// counting it but the computer queue's "leftover" line.
//
// What is a finished helper's: everything its engine (its Claude Code or Codex program on the host) started and that is
// still running after the engine ended. Windows: programs whose parent was the engine (orphans keep their parent's id)
// and what they started, each started after the engine did. macOS and Linux: the engine led its own process group
// (host.mjs engineSpawnOptions, 25f314ca), so its programs keep that group id after it has gone (orphans are moved to
// launchd, so their parent's id no longer says).
//
// What is kept (in use): a program listening on the port of a page open in the Browser tab or App Studio, or one that
// another program (the owner's browser, another helper, a test) is connected to; with what started it and what it
// started. Everything else is stopped by its process id (never by name). Evani.App itself, the helper hosts and other
// helpers' engines are never touched.
//
// Pure: no Electron, no I/O (tests/helperLeftovers.test.mjs). Wired in helperLeftovers.ts.

/** How long after a helper finishes before what it left is looked at (a quick follow-up keeps its servers). */
export const SHUTDOWN_GRACE_MS = 60_000
/** A program started this long before its engine is not the engine's (clock and record slack). */
export const START_SLACK_MS = 5_000

export interface LeftProc {
  pid: number
  ppid: number
  pgid?: number // macOS and Linux
  startMs?: number // when it started (ms since 1970), when known
  cmd: string
}

export interface GoneEngine {
  pid: number
  startedAt: number // ms since 1970: no later than the engine's own start (the host's record is made just before)
  exitedAt?: number
}

/** A helper's run as the Threads list has it: whether it has finished for good (nothing will carry it on). */
export interface RunFacts {
  endedAt?: number
  archived?: unknown
  paused?: boolean
  handedOver?: boolean
  sentBack?: boolean
  help?: unknown
  wait?: { for?: unknown; mode?: string }
  qq?: { stage?: string }
}

export function runFinished(run: RunFacts | undefined | null): boolean {
  if (!run) return false
  if (run.archived) return true
  if (!run.endedAt || run.paused || run.handedOver || run.sentBack || run.help) return false
  if (run.wait?.for && run.wait.mode === 'on') return false
  const stage = run.qq?.stage
  if (stage === 'reviewing' || stage === 'rereview' || stage === 'sent') return false
  return true
}

/**
 * What a gone engine left running: its programs and everything under them. Empty while the engine still runs.
 * `protect`: never these, nor anything under them (Evani.App, the helper hosts, other helpers' engines).
 */
export function leftBehind(procs: readonly LeftProc[], engine: GoneEngine, platform: string, protect: ReadonlySet<number> = new Set()): LeftProc[] {
  if (!(engine.pid > 4)) return []
  const since = engine.startedAt - START_SLACK_MS
  const holder = procs.find((p) => p.pid === engine.pid)
  // Something runs with the engine's id. Started after the engine ended: its id was taken again, and what that newer
  // program started is not the engine's. Otherwise it is the engine itself (or can't be told apart): nothing yet.
  if (holder && (holder.startMs === undefined || holder.startMs < (engine.exitedAt ?? Infinity))) return []
  const reusedAt = holder?.startMs
  const ours = (p: LeftProc): boolean => {
    if (p.pid === engine.pid || protect.has(p.pid) || p.pid <= 4) return false
    if (p.startMs === undefined) return reusedAt === undefined
    if (p.startMs < since) return false
    return reusedAt === undefined || p.startMs < reusedAt
  }
  const kids = new Map<number, LeftProc[]>()
  for (const p of procs) {
    if (p.ppid === p.pid) continue
    const list = kids.get(p.ppid)
    if (list) list.push(p)
    else kids.set(p.ppid, [p])
  }
  const under = (starts: readonly LeftProc[], skip: ReadonlySet<number>): Map<number, LeftProc> => {
    const out = new Map<number, LeftProc>()
    const stack = [...starts]
    while (stack.length) {
      const p = stack.pop()!
      if (out.has(p.pid) || skip.has(p.pid)) continue
      out.set(p.pid, p)
      for (const k of kids.get(p.pid) ?? []) {
        if (p.startMs !== undefined && k.startMs !== undefined && k.startMs + 1000 < p.startMs) continue // a reused id
        stack.push(k)
      }
    }
    return out
  }
  // What is protected, with everything under it, is never counted (a group can hold both).
  const guarded = new Set(under(procs.filter((p) => protect.has(p.pid)), new Set()).keys())
  const roots = procs.filter((p) => ours(p) && !guarded.has(p.pid) && (p.ppid === engine.pid || (platform !== 'win32' && p.pgid === engine.pid)))
  return [...under(roots, guarded).values()]
}

/** Who listens on which local TCP port, and who is connected to which port (client side). */
export interface PortFacts {
  listens: Map<number, number[]> // pid -> ports it listens on
  clients: { pid: number; port: number }[] // a program connected to `port` (the server's port)
}

const portOf = (addr: string): number => {
  const m = /:(\d+)$/.exec(addr.trim())
  return m ? Number(m[1]) : 0
}

/** Notes that `pid` listens on `port`. */
export function addListen(facts: PortFacts, pid: number, port: number): void {
  if (!(pid > 0) || !(port > 0)) return
  const list = facts.listens.get(pid)
  if (!list) facts.listens.set(pid, [port])
  else if (!list.includes(port)) list.push(port)
}

/** `netstat -ano` (Windows): listening sockets and established connections. */
export function parseNetstat(text: string): PortFacts {
  const facts: PortFacts = { listens: new Map(), clients: [] }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+)\s+(\S+)\s+(LISTENING|ESTABLISHED)\s+(\d+)\s*$/i.exec(line)
    if (!m) continue
    const pid = Number(m[4])
    if (/^LISTENING$/i.test(m[3])) addListen(facts, pid, portOf(m[1]))
    else if (pid > 0) facts.clients.push({ pid, port: portOf(m[2]) })
  }
  return facts
}

/** `lsof -nP -iTCP` (macOS, Linux): "node 4242 me 23u IPv4 0x1 0t0 TCP 127.0.0.1:5173 (LISTEN)", "a->b (ESTABLISHED)". */
export function parseLsof(text: string): PortFacts {
  const facts: PortFacts = { listens: new Map(), clients: [] }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\S+\s+(\d+)\s.*\bTCP\s+(\S+)\s+\((LISTEN|ESTABLISHED)\)\s*$/.exec(line)
    if (!m) continue
    const pid = Number(m[1])
    if (m[3] === 'LISTEN') addListen(facts, pid, portOf(m[2]))
    else {
      const [, remote] = m[2].split('->')
      if (remote) facts.clients.push({ pid, port: portOf(remote) })
    }
  }
  return facts
}

/** `ps -axo pid=,ppid=,pgid=,etime=,command=` (macOS, Linux), start times from the elapsed time. */
export function parsePs(text: string, now: number): LeftProc[] {
  const out: LeftProc[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line)
    if (!m) continue
    const el = etimeMs(m[4])
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), ...(el !== null ? { startMs: now - el } : {}), cmd: m[5] })
  }
  return out
}

/** ps's elapsed time "[[dd-]hh:]mm:ss" in ms; null when it can't be read. */
export function etimeMs(t: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(t.trim())
  if (!m) return null
  return (((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4])) * 1000
}

/** The ports of local pages (http://localhost:5173/ → 5173). */
export function localPorts(urls: readonly string[]): number[] {
  const out = new Set<number>()
  for (const u of urls) {
    try {
      const x = new URL(u)
      if (!/^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/i.test(x.hostname)) continue
      const port = x.port ? Number(x.port) : x.protocol === 'https:' ? 443 : x.protocol === 'http:' ? 80 : 0
      if (port > 0) out.add(port)
    } catch {
      // Not an address.
    }
  }
  return [...out]
}

export interface Plan {
  stop: LeftProc[]
  kept: { proc: LeftProc; why: string }[]
}

export const KEEP_PAGE = 'a page open in the Browser tab or App Studio uses it'
export const KEEP_CONNECTED = 'another program is still connected to it'

/**
 * Splits what was left into what is stopped and what is still in use. Kept: a program listening on a kept page's port,
 * or one that a program outside what was left is connected to; and, with it, what it started and what started it.
 */
export function shutdownPlan(left: readonly LeftProc[], facts: PortFacts, keepPorts: readonly number[]): Plan {
  const mine = new Map(left.map((p) => [p.pid, p] as const))
  const why = new Map<number, string>()
  const keep = new Set(keepPorts)
  for (const p of left) {
    const ports = facts.listens.get(p.pid) ?? []
    if (ports.some((port) => keep.has(port))) why.set(p.pid, KEEP_PAGE)
    else if (ports.some((port) => facts.clients.some((c) => c.port === port && !mine.has(c.pid) && c.pid !== p.pid))) why.set(p.pid, KEEP_CONNECTED)
  }
  const kept = new Set(why.keys())
  // What started a kept program (up its parent chain, within what was left) and what it started.
  for (const pid of [...kept]) {
    let up = mine.get(mine.get(pid)?.ppid ?? -1)
    while (up && !kept.has(up.pid)) {
      kept.add(up.pid)
      why.set(up.pid, why.get(pid)!)
      up = mine.get(up.ppid)
    }
  }
  let grew = true
  while (grew) {
    grew = false
    for (const p of left) {
      if (kept.has(p.pid) || !kept.has(p.ppid)) continue
      kept.add(p.pid)
      why.set(p.pid, why.get(p.ppid)!)
      grew = true
    }
  }
  return {
    stop: left.filter((p) => !kept.has(p.pid)),
    kept: left.filter((p) => kept.has(p.pid)).map((p) => ({ proc: p, why: why.get(p.pid)! }))
  }
}

/** "node vite.js": the program and the first thing it was given that looks like a file. */
export function labelOf(cmd: string): string {
  const words = cmd.match(/"[^"]*"|\S+/g) ?? []
  const program = (words[0] ?? 'program').replace(/^"|"$/g, '').replace(/\\/g, '/').split('/').pop()!.replace(/\.(exe|cmd|bat|com)$/i, '') || 'program'
  const arg = words.slice(1).map((w) => w.replace(/^"|"$/g, '')).find((w) => !w.startsWith('-') && /[.\\/]/.test(w))
  return arg ? `${program} ${(arg.replace(/\\/g, '/').split('/').pop() ?? arg).slice(0, 40)}` : program
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** The line its Threads row shows. null: nothing was left. */
export function shutDownNote(stopped: readonly LeftProc[], kept: readonly { proc: LeftProc; why: string }[]): string | null {
  if (!stopped.length && !kept.length) return null
  const names = [...new Set(stopped.map((p) => labelOf(p.cmd)))].slice(0, 3)
  const parts: string[] = []
  if (stopped.length) parts.push(`Shut down ${plural(stopped.length, 'program', 'programs')} it left running, not in use (${names.join(', ')}${stopped.length > names.length ? ', …' : ''})`)
  if (kept.length) parts.push(`${stopped.length ? 'kept' : 'Kept'} ${plural(kept.length, 'program', 'programs')} still in use (${kept[0].why})`)
  return `${parts.join('; ')}.`
}
