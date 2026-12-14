// The freeze watch's pure parts, without Electron (tests load this directly).
// freezeWatch.ts runs them.
//
// Why. On 8 October 2026 the whole PC stopped responding twice while Evani.App
// ran (18:36-18:44 and about 20:55). Windows logged nothing; the only traces
// were in agents' transcripts (every command, even `git diff`, took minutes)
// and one line from Chromium saying Evani.App's graphics process had hung. So
// Evani.App now keeps its own record, small enough to leave on all the time:
//
//   snapshot (30 s)   Evani.App's own processes (Electron's metrics: CPU,
//                     memory, the graphics process), the PC's CPU and free
//                     memory, and how late Evani.App's clocks ran
//   census (2 min)    every process on the PC (one PowerShell call): what
//                     Evani.App started (sessions, workers' builds, browsers,
//                     phones), the busiest processes, and processes a finished
//                     worker left running ("orphans")
//   stalls            two clocks tick every second: the main thread's and a
//                     worker thread's. Both late = the whole PC stopped; only
//                     the main thread late = Evani.App itself was busy
//   marker            userData/logs/last-activity.json, rewritten and flushed
//                     to disk every few seconds by the worker thread (so it
//                     keeps going while the main thread is stuck): the last
//                     things Evani.App did. After a hard power-off the next
//                     start reads it and logs what was going on
//
// Everything goes to userData/logs/health.log (4 MB, then health.1.log and
// health.2.log: at most 12 MB, about four days; a line is about 500 bytes).

export const TICK_MS = 1000
export const STALL_MS = 5000 // a clock this late counts as a stall
export const SNAPSHOT_EVERY_MS = 30_000
export const CENSUS_EVERY_MS = 3 * 60_000 // also the leftover sweep (procRegistryCore.ts SWEEP_EVERY_MS, owner 2026-11-08: every 180 s)
export const CENSUS_SOON_MS = 60_000 // after a stall or a graphics failure, at most this often
export const CENSUS_TIMEOUT_MS = 20_000
export const CENSUS_GONE_CHECK_MS = 5000 // after the kill: how often to look whether the old census really is gone

// Is this process still running? (signal 0 only asks; it sends nothing). `kill` is injectable for tests.
export function pidAlive(pid: number | undefined, kill: (pid: number, sig: 0) => unknown = (p, s) => process.kill(p, s)): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    kill(pid, 0)
    return true
  } catch (e) {
    // EPERM: it exists but isn't ours to signal; anything else (ESRCH): gone.
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}
// The marker (logs/last-activity.json), written by its own thread (MARKER_WORKER_CODE): when something changed at
// most every MARKER_EVERY_MS, otherwise every MARKER_HEARTBEAT_MS to say Evani.App is still there. Forced to the disk
// (fsync) only every MARKER_SYNC_MS, after a stall, and for the Browser tab's last steps (at most every 2 s): the
// 17 Nov 2026 disk watch found it rewritten with an fsync every 2 s, and the drive holding those saves for 33–46 s.
// A plain write already survives Evani.App crashing; only a power cut or a Windows crash needs the fsync.
export const MARKER_EVERY_MS = 5000
export const MARKER_HEARTBEAT_MS = 15_000
export const MARKER_SYNC_MS = 30_000
export const MARKER_SLOW_MS = 2000 // the marker's own save this slow is logged (the drive held it), not counted as a stall
export const LOG_MAX_BYTES = 4 * 1024 * 1024
export const LOG_KEEP = 3
export const MAX_ACTIVITIES = 25
export const MAX_BROWSER_TRAIL = 12 // the Browser tab's own last steps (browserTrailCore.ts), kept apart
export const MAX_STALLS = 8

// The marker's thread (freezeWatch.ts startWorker; tests/markerSave.test.mjs). It keeps its own clock (a late tick is
// a stall of the PC, stallKind) and writes the marker as above. Each state message is answered with "took", so the
// main thread sends the next only then: while the drive holds this thread's save, the main thread keeps one newest
// state, not a growing queue of messages. Its own slow save is reported as such and its clock set again after it,
// so a held save never reads as the PC stalling.
export const MARKER_WORKER_CODE = `
const { parentPort, workerData } = require('node:worker_threads')
const fs = require('node:fs')
const { file, tick, stallMs, every, heartbeat, syncEvery, slowMs } = workerData
const state = workerData.state
let expected = Date.now() + tick
let lastWrite = 0
let lastSync = 0
let syncNext = true
let dirty = true
function write() {
  const started = Date.now()
  state.heartbeatAt = started
  const durable = syncNext || started - lastSync >= syncEvery
  const tmp = file + '.tmp'
  const fd = fs.openSync(tmp, 'w')
  try { fs.writeFileSync(fd, JSON.stringify(state)); if (durable) fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(tmp, file)
  lastWrite = Date.now()
  if (durable) { lastSync = lastWrite; syncNext = false }
  dirty = false
  const took = lastWrite - started
  if (took >= slowMs) parentPort.postMessage({ type: 'slow-save', ms: took, durable })
  expected = Date.now() + tick
}
const tryWrite = () => { try { write() } catch { expected = Date.now() + tick } }
setInterval(() => {
  const now = Date.now()
  const late = now - expected
  expected = now + tick
  if (late >= 250) parentPort.postMessage({ type: 'lag', ms: late })
  if (late >= stallMs) {
    const s = { from: now - late - tick, to: now, ms: late + tick }
    state.stalls = (state.stalls || []).concat([s]).slice(-${MAX_STALLS})
    parentPort.postMessage({ type: 'stall', stall: s })
    dirty = true
    syncNext = true
  }
  if (now - lastWrite >= heartbeat || (dirty && now - lastWrite >= every)) tryWrite()
}, tick)
let soon = null
function flushSoon() {
  if (Date.now() - lastSync >= 2000) syncNext = true
  const wait = 200 - (Date.now() - lastWrite)
  if (wait <= 0) return tryWrite()
  if (!soon) soon = setTimeout(() => { soon = null; if (dirty) tryWrite() }, wait)
}
parentPort.on('message', (m) => {
  if (m.type === 'state') { Object.assign(state, m.state); dirty = true; if (m.flush) flushSoon() }
  parentPort.postMessage({ type: 'took' })
})
`

// ---- What the main thread is stuck in (the stall stack) ----
//
// A stall's lag line is only written once the main thread is free again, and a start the updater ends
// first (it didn't report healthy in time) leaves nothing to say what held it (2026-10-30: a new version
// sat 45 s with no line at all). This second worker hears the main thread say "alive" every second;
// once it hasn't for STACK_AFTER_MS, it pauses the main thread through Node's inspector (which reaches a
// thread busy in JavaScript), writes where it is (the top frames) to health.log and to stderr (the
// updater's launch log, so its error report shows it), and resumes it at once. A long stall is sampled
// again every STACK_AFTER_MS (a loop through several functions shows as such), at most STACK_MAX_DUMPS
// per run. Stuck in a native call (a sync read, a child process), the pause waits for the next
// JavaScript: that is written too, after a note that it is waiting.
//
// Short stalls too (21 Nov 2026: the owner's main thread stopped 2-4.4 s at a time, a third of the time, and the
// lag lines named nothing: the work ran from timers, which no label covers). From STACK_QUICK_MS into a stall the
// worker takes the stack the same way, again STACK_QUICK_GAP_MS later while it lasts (at most STACK_QUICK_MAX per
// stall, STACK_QUICK_PER_HOUR an hour), and hands it to the main thread ('stack' message) instead of writing it:
// the stall's lag line (lagWatch.ts) carries it, so every stall over half a second says what held it. The pause
// costs the stalled thread a few milliseconds; a thread that keeps saying "alive" is never paused.
export const STACK_AFTER_MS = 10_000
export const STACK_ALIVE_MS = 100
export const STACK_MAX_DUMPS = 5
export const STACK_QUICK_MS = 400
export const STACK_QUICK_GAP_MS = 1000
export const STACK_QUICK_MAX = 3
export const STACK_QUICK_PER_HOUR = 600
export const STACK_WORKER_CODE = `
const { parentPort, workerData } = require('node:worker_threads')
const fs = require('node:fs')
const { out, afterMs, maxDumps } = workerData
const hangMs = workerData.hangMs || 0
const quickMs = workerData.quickMs || 0, quickGap = workerData.quickGapMs || 1000, quickMax = workerData.quickMax || 3, perHour = workerData.quickPerHour || 600
let alive = Date.now(), nextLate = afterMs, dumps = 0, session = null, quickNext = quickMs, quickTaken = 0
const quickTimes = []
let hanging = false, lastHangAt = -Infinity
parentPort.on('message', (m) => {
  if (m !== 'alive') return
  const now = Date.now()
  if (hanging) write('hang-recovered', { where: 'main', ms: now - alive })
  hanging = false
  alive = now; nextLate = afterMs; quickNext = quickMs; quickTaken = 0
})
function write(kind, data) {
  const line = new Date().toISOString() + ' ' + kind + ' ' + JSON.stringify(data) + '\\n'
  try { fs.appendFileSync(out, line) } catch {}
  try { fs.writeSync(2, '[freeze watch] ' + kind + ' ' + JSON.stringify(data) + '\\n') } catch {}
}
const frameText = (f, urls) => {
  const url = String(f.url || urls.get(f.location?.scriptId) || '').replace(/^file:\\/\\/\\/?/, '')
  const file = url.split(/[\\\\/]/).slice(-2).join('/') || '(native)'
  return (f.functionName || '(anonymous)') + ' ' + file + ':' + ((f.location?.lineNumber ?? 0) + 1) + ':' + ((f.location?.columnNumber ?? 0) + 1)
}
function dump(lateMs, quick) {
  let inspector
  try { inspector = require('node:inspector') } catch (e) { return quick ? undefined : write('stall-stack', { lateMs, error: 'no inspector: ' + e.message }) }
  const s = new inspector.Session()
  session = s
  const urls = new Map()
  s.on('Debugger.scriptParsed', (msg) => { if (msg.params?.url) urls.set(msg.params.scriptId, msg.params.url) })
  let settled = false
  const end = () => { try { s.disconnect() } catch {} if (session === s) session = null }
  const timer = quick ? null : setTimeout(() => { if (!settled) write('stall-stack', { lateMs, waiting: 'the main thread is in a native call (no JavaScript running); its next JavaScript is written when it comes' }) }, 3000)
  s.on('Debugger.paused', (msg) => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    const frames = (msg.params?.callFrames ?? []).slice(0, 30).map((f) => frameText(f, urls))
    const at = Date.now()
    if (!quick) write('stall-stack', { lateMs: at - alive, frames })
    // Every sample goes to the main thread too, for the stall's own lag line (it reads it once it is free again).
    try { parentPort.postMessage({ type: 'stack', at, since: alive, frames }) } catch {}
    try { s.post('Debugger.resume', () => end()) } catch { end() }
  })
  try {
    s.connectToMainThread()
    s.post('Debugger.enable', () => { try { s.post('Debugger.pause') } catch (e) { settled = true; clearTimeout(timer); write('stall-stack', { lateMs, error: e.message }); end() } })
  } catch (e) {
    settled = true
    clearTimeout(timer)
    write('stall-stack', { lateMs, error: e.message })
    end()
  }
}
setInterval(() => {
  const now = Date.now(), late = now - alive
  // An inspector pause cannot land until a native call returns. Record the missing heartbeat independently.
  if (hangMs && late >= hangMs && !hanging && now - lastHangAt >= 30_000) {
    hanging = true
    lastHangAt = now
    write('hang-start', { where: 'main', ms: late })
  }
  if (session) return
  if (late >= nextLate && dumps < maxDumps) {
    nextLate = late + afterMs
    dumps++
    return dump(late, false)
  }
  if (!quickMs || late < quickNext || quickTaken >= quickMax) return
  while (quickTimes.length && now - quickTimes[0] > 3600000) quickTimes.shift()
  if (quickTimes.length >= perHour) return
  quickTimes.push(now)
  quickTaken++
  quickNext = late + quickGap
  dump(late, true)
}, ${Math.min(100, STACK_ALIVE_MS)})
`
// The stall-stack samples the main thread has heard of (freezeWatch.ts keeps the last few): those taken during
// [from, to] (wall-clock ms), each as its top frames, for the stall's lag line. A sample taken after the stall had
// already ended (the pause landed on the next piece of work) is left out.
export interface StackSample { at: number; since: number; frames: string[] }
export const STACK_KEEP = 30
export function stacksDuring(list: readonly StackSample[], from: number, to: number, frames = 12): { atMs: number; frames: string[] }[] {
  return list
    .filter((s) => s.at >= from - 50 && s.at <= to + 50)
    .slice(-STACK_QUICK_MAX)
    .map((s) => ({ atMs: Math.max(0, Math.round(s.at - from)), frames: s.frames.slice(0, frames) }))
}
// A headless browser a finished worker left running is stopped after this long
// on its own (it can't be in use: what started it has gone).
export const ORPHAN_BROWSER_MS = 60 * 60_000

// ---- Activities: the last things Evani.App did ----

export interface Activity {
  at: number
  what: string
}

export function addActivity(list: Activity[], what: string, at: number, max = MAX_ACTIVITIES): Activity[] {
  const clean = what.replace(/\s+/g, ' ').trim().slice(0, 240)
  if (!clean) return list
  return [...list, { at, what: clean }].slice(-max)
}

const oneLine = (s: unknown, max: number) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}
const baseName = (p: unknown) => String(p ?? '').split(/[\\/]/).pop() || ''

// One worker step, as the marker shows it: the command itself for shell steps
// (that's what tells you what was running), otherwise the tool and its target.
export function stepLine(project: string, agent: string, tool: string, input: any): string {
  const t = input ?? {}
  let what: string
  if (tool === 'Bash' || tool === 'PowerShell') what = `${tool}${t.run_in_background ? ' (background)' : ''}: ${oneLine(t.command, 160)}`
  else if (tool === 'Agent' || tool === 'Task') what = `started a ${t.subagent_type || 'worker'}: ${oneLine(t.description, 80)}`
  else if (['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) what = `${tool} ${baseName(t.file_path || t.notebook_path)}`
  else what = tool.replace(/^mcp__/, '')
  return `${project} › ${agent}: ${what}`
}

// ---- Stalls ----

export interface Stall {
  from: number
  to: number
  ms: number
}

// A clock that should have ticked at `expected` and ran at `now`.
export function stallOf(expected: number, now: number, threshold = STALL_MS): Stall | null {
  const late = now - expected
  if (late < threshold) return null
  return { from: expected - TICK_MS, to: now, ms: late + TICK_MS }
}

// The named slow tasks (lagWatchCore.ts track/noteSlowTask, times by performance.now()) that ran during a stall (times by
// the wall clock), longest first, at most `max`: a stall line names what held the main thread (10 Dec 2026: the owner's
// 30-second freeze opening Evani.commons logged three 7-second stalls with nothing to say what ran).
export function stallTasks(s: Stall, tasks: readonly { label: string; start: number; ms: number }[], wallNow: number, perfNow: number, max = 3): { label: string; ms: number }[] {
  const from = perfNow - (wallNow - s.from)
  const to = perfNow - (wallNow - s.to)
  return tasks
    .filter((t) => t.start <= to && t.start + t.ms >= from)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, max)
    .map((t) => ({ label: t.label, ms: Math.round(t.ms) }))
}

const overlaps = (a: { from: number; to: number }, b: { from: number; to: number }, slack = 1500) => a.from <= b.to + slack && b.from <= a.to + slack

export type StallKind = 'pc' | 'vibedeck' | 'sleep'

// The main thread's stall, explained by the other clock and the power events:
// the worker thread late too = the whole PC (or the whole process) stopped;
// the PC asleep meanwhile = not a stall at all.
export function stallKind(main: Stall, workerStalls: Stall[], sleeps: { from: number; to: number }[]): StallKind {
  if (sleeps.some((s) => overlaps(main, s))) return 'sleep'
  if (workerStalls.some((w) => overlaps(main, w) && w.ms >= main.ms * 0.5)) return 'pc'
  return 'vibedeck'
}

export function describeStall(kind: StallKind, s: Stall): string {
  const secs = Math.round(s.ms / 1000)
  if (kind === 'pc') return `The whole PC stopped for about ${secs}s (Evani.App's two clocks were both late)`
  if (kind === 'sleep') return `The PC was asleep for about ${secs}s`
  return `Evani.App's main process was busy for about ${secs}s (the rest of the PC kept going)`
}

// ---- The PC's CPU (os.cpus() deltas) ----

export interface CpuTimes {
  user: number
  nice: number
  sys: number
  idle: number
  irq: number
}

export function cpuPercent(before: { times: CpuTimes }[], after: { times: CpuTimes }[]): number | null {
  if (!before.length || before.length !== after.length) return null
  let busy = 0
  let total = 0
  for (let i = 0; i < after.length; i++) {
    const a = after[i].times
    const b = before[i].times
    const t = a.user + a.nice + a.sys + a.idle + a.irq - (b.user + b.nice + b.sys + b.idle + b.irq)
    total += t
    busy += t - (a.idle - b.idle)
  }
  return total > 0 ? Math.round((busy / total) * 1000) / 10 : null
}

// ---- Evani.App's own processes (app.getAppMetrics) ----

export interface AppMetric {
  pid: number
  type: string
  cpu: { percentCPUUsage: number }
  memory: { workingSetSize: number } // KB
}

export interface MetricsSummary {
  procs: number
  cpu: number // % of one core, all of Evani.App's Electron processes
  mb: number
  byType: Record<string, { n: number; cpu: number; mb: number }>
  gpu: { pid: number; cpu: number; mb: number } | null
}

export function summarizeMetrics(metrics: AppMetric[]): MetricsSummary {
  const byType: MetricsSummary['byType'] = {}
  let cpu = 0
  let kb = 0
  let gpu: MetricsSummary['gpu'] = null
  for (const m of metrics) {
    const c = m.cpu?.percentCPUUsage ?? 0
    const k = m.memory?.workingSetSize ?? 0
    cpu += c
    kb += k
    const t = (byType[m.type] ??= { n: 0, cpu: 0, mb: 0 })
    t.n++
    t.cpu = Math.round((t.cpu + c) * 10) / 10
    t.mb = Math.round(t.mb + k / 1024)
    if (m.type === 'GPU') gpu = { pid: m.pid, cpu: Math.round(c * 10) / 10, mb: Math.round(k / 1024) }
  }
  return { procs: metrics.length, cpu: Math.round(cpu * 10) / 10, mb: Math.round(kb / 1024), byType, gpu }
}

// Chromium's exit codes for a child process (content/public/common/result_codes.h).
export function childGoneText(d: { type: string; reason: string; exitCode: number; name?: string; serviceName?: string }): string {
  const what = d.type === 'GPU' ? "Evani.App's graphics process" : `Evani.App's ${d.name || d.serviceName || d.type} process`
  const why =
    d.exitCode === 2 && d.type === 'GPU'
      ? 'hung (Chromium stopped it after it stopped responding for many seconds) and was restarted'
      : d.reason === 'oom'
        ? 'ran out of memory'
        : d.reason === 'killed'
          ? 'was ended from outside'
          : d.reason === 'launch-failed'
            ? "couldn't start"
            : `stopped (${d.reason})`
  return `${what} ${why}, exit code ${d.exitCode}`
}

// ---- The census: every process on the PC ----

export interface Proc {
  pid: number
  ppid: number
  name: string
  created: number // ms since 1970; 0 when Windows doesn't say
  mb: number
  privMb?: number // private bytes (committed memory), MB, when the census read them
  cpuMs: number // CPU time used so far
  cmd: string
}

// One line per process from CENSUS_SCRIPT: pid, parent, name, created,
// working set (bytes), CPU time (ms), "p=" private bytes (2026-11-08; older
// lines have none), command line, separated by tabs.
export const CENSUS_SCRIPT = [
  "$ErrorActionPreference='SilentlyContinue'; $ProgressPreference='SilentlyContinue'",
  '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
  '$TAB=[char]9',
  'foreach ($p in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate,WorkingSetSize,PrivatePageCount,KernelModeTime,UserModeTime,CommandLine) {',
  "  $c=[string]$p.CommandLine; if ($c.Length -gt 400) { $c=$c.Substring(0,400) }; $c=$c -replace '[\\t\\r\\n]',' '",
  '  $made= if ($p.CreationDate) { ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() } else { 0 }',
  "  [Console]::Out.WriteLine([string]$p.ProcessId+$TAB+$p.ParentProcessId+$TAB+$p.Name+$TAB+$made+$TAB+$p.WorkingSetSize+$TAB+[math]::Round(([double]$p.KernelModeTime+[double]$p.UserModeTime)/10000)+$TAB+'p='+[int64]$p.PrivatePageCount+$TAB+$c)",
  '}'
].join('\n')

export function parseCensus(text: string): Proc[] {
  const out: Proc[] = []
  for (const line of text.split(/\r?\n/)) {
    const f = line.split('\t')
    if (f.length < 6) continue
    const pid = Number(f[0])
    if (!Number.isInteger(pid) || pid < 0) continue
    const priv = /^p=(\d+)$/.exec(f[6] ?? '')
    out.push({
      pid,
      ppid: Number(f[1]) || 0,
      name: f[2] || '',
      created: Number(f[3]) || 0,
      mb: Math.round((Number(f[4]) || 0) / 1048576),
      ...(priv ? { privMb: Math.round(Number(priv[1]) / 1048576) } : {}),
      cpuMs: Number(f[5]) || 0,
      cmd: f.slice(priv ? 7 : 6).join('\t').trim()
    })
  }
  return out
}

const procKey = (p: { pid: number; created: number }) => `${p.pid}:${p.created}`
const lower = (n: string) => n.toLowerCase().replace(/\.exe$/, '')

// A browser started for automation (a worker's screenshots or checks), never
// your own: only its main process (no --type=), and it runs headless or is
// remote-controlled.
export function isHeadlessBrowser(p: Proc): boolean {
  const n = lower(p.name)
  if (n === 'chrome-headless-shell') return !/--type=/.test(p.cmd)
  if (!['chrome', 'msedge', 'chromium', 'brave'].includes(n)) return false
  if (/--type=/.test(p.cmd)) return false
  return /--headless\b/.test(p.cmd) || /--remote-debugging-(port|pipe)\b/.test(p.cmd)
}

export const isEmulator = (p: Proc) => /^(emulator|qemu-system-[\w-]+)$/.test(lower(p.name))

// What Evani.App remembers about a process a worker started (kept across restarts).
export interface Known {
  pid: number
  created: number
  name: string
  firstSeen: number
  orphanSince?: number
}

export interface CensusResult {
  tree: number // processes Evani.App started (all its descendants)
  sessions: number // Claude Code sessions (claude.exe) among them
  byName: Record<string, number> // the tree, by program
  treeMb: number
  pcProcs: number
  emulators: { pid: number; mb: number; cmd: string }[]
  headless: { pid: number; mb: number; ageMin: number; orphan: boolean; parentGone: boolean }[]
  orphans: { pid: number; name: string; mb: number; ageMin: number; orphanMin: number; cmd: string }[]
  busiest: { pid: number; name: string; cores: number }[] // since the last census
  toStop: Proc[] // headless browsers left running by finished workers, long enough
  known: Known[] // the new memory of worker processes
}

// Every process descended from `rootPid` (a child must be newer than its
// parent: Windows reuses process ids).
export function descendants(procs: Proc[], rootPid: number): Proc[] {
  const byParent = new Map<number, Proc[]>()
  for (const p of procs) {
    const list = byParent.get(p.ppid)
    if (list) list.push(p)
    else byParent.set(p.ppid, [p])
  }
  const root = procs.find((p) => p.pid === rootPid)
  if (!root) return []
  const out: Proc[] = []
  const seen = new Set<number>([root.pid])
  const queue = [root]
  while (queue.length) {
    const parent = queue.shift()!
    for (const c of byParent.get(parent.pid) ?? []) {
      if (seen.has(c.pid) || (parent.created && c.created && c.created < parent.created)) continue
      seen.add(c.pid)
      out.push(c)
      queue.push(c)
    }
  }
  return out
}

export function analyseCensus(
  procs: Proc[],
  o: { mainPid: number; now: number; known: Known[]; before?: { at: number; cpuMs: Map<string, number> } | null; cores: number }
): CensusResult {
  const alive = new Map<string, Proc>()
  const byPid = new Map<number, Proc>()
  for (const p of procs) {
    alive.set(procKey(p), p)
    byPid.set(p.pid, p)
  }
  const tree = descendants(procs, o.mainPid)
  const treeKeys = new Set(tree.map(procKey))
  const byName: Record<string, number> = {}
  for (const p of tree) byName[lower(p.name)] = (byName[lower(p.name)] ?? 0) + 1

  // Workers' processes: everything below a Claude Code session in the tree.
  const workerProcs = tree.filter((p) => lower(p.name) === 'claude').flatMap((s) => descendants(procs, s.pid))
  const parentAlive = (p: Proc) => {
    const parent = byPid.get(p.ppid)
    return !!parent && (!parent.created || !p.created || parent.created <= p.created)
  }

  const known = new Map<string, Known>()
  for (const k of o.known) if (alive.has(procKey(k))) known.set(procKey(k), { ...k })
  for (const p of workerProcs) if (!known.has(procKey(p))) known.set(procKey(p), { pid: p.pid, created: p.created, name: p.name, firstSeen: o.now })

  const orphans: CensusResult['orphans'] = []
  const toStop: Proc[] = []
  for (const k of known.values()) {
    const p = alive.get(procKey(k))!
    // Still inside Evani.App's tree, or its parent is alive: not left behind.
    if (treeKeys.has(procKey(p)) && parentAlive(p)) {
      delete k.orphanSince
      continue
    }
    if (parentAlive(p)) continue
    k.orphanSince ??= o.now
    // Only report the top of an orphaned group (its children come with it).
    const orphanMin = Math.round((o.now - k.orphanSince) / 60_000)
    orphans.push({ pid: p.pid, name: p.name, mb: p.mb, ageMin: p.created ? Math.round((o.now - p.created) / 60_000) : -1, orphanMin, cmd: p.cmd.slice(0, 160) })
    if (isHeadlessBrowser(p) && o.now - k.orphanSince >= ORPHAN_BROWSER_MS) toStop.push(p)
  }

  // Every automation browser on the PC, whoever started it: `orphan` = a
  // Evani.App worker's, left running; `parentGone` = what started it has ended
  // (a worker's `(cmd &)` loses its parent at once, so not always provably ours).
  const orphanPids = new Set(orphans.map((x) => x.pid))
  const headless = procs
    .filter(isHeadlessBrowser)
    .map((p) => ({ pid: p.pid, mb: p.mb, ageMin: p.created ? Math.round((o.now - p.created) / 60_000) : -1, orphan: orphanPids.has(p.pid), parentGone: !parentAlive(p) }))
  const emulators = procs.filter(isEmulator).map((p) => ({ pid: p.pid, mb: p.mb, cmd: p.cmd.slice(0, 160) }))

  let busiest: CensusResult['busiest'] = []
  if (o.before && o.now > o.before.at) {
    const secs = (o.now - o.before.at) / 1000
    busiest = procs
      .map((p) => {
        const was = o.before!.cpuMs.get(procKey(p))
        return { pid: p.pid, name: p.name, cores: was === undefined || p.pid === 0 ? 0 : (p.cpuMs - was) / 1000 / secs }
      })
      .filter((x) => x.cores >= 0.05)
      .sort((a, b) => b.cores - a.cores)
      .slice(0, 6)
      .map((x) => ({ ...x, cores: Math.round(x.cores * 100) / 100 }))
  }

  return {
    tree: tree.length,
    sessions: byName.claude ?? 0,
    byName,
    treeMb: tree.reduce((s, p) => s + p.mb, 0),
    pcProcs: procs.length,
    emulators,
    headless,
    orphans,
    busiest,
    toStop,
    known: [...known.values()]
  }
}

export function cpuTimesOf(procs: Proc[]): Map<string, number> {
  return new Map(procs.map((p) => [procKey(p), p.cpuMs]))
}

// ---- After a start: how did the last run end? ----

export interface Marker {
  pid: number
  startedAt: number
  heartbeatAt: number
  activities: Activity[]
  browser?: Activity[] // the Browser tab's last steps (since 0.4.1), also among activities while they're recent
  stalls: Stall[]
  snapshot?: unknown
  census?: unknown
}

// Written when a run ends: by quitting, or by Windows shutting down or restarting.
export interface ExitNote {
  pid: number
  at: number
  how: 'quit' | 'windows-shutdown'
}

// What happened to the last run, or null when it was quit normally.
// `bootAt`: when Windows last started; a last sign of life before that means
// the PC restarted (or lost power) while Evani.App was running. A restart from
// the Start menu after a freeze ends the run "by Windows", so that is
// reported too (with what was going on), not treated as a normal quit.
export function previousRunReport(prev: Marker | null, exit: ExitNote | null, me: number, bootAt: number): string | null {
  if (!prev || typeof prev.heartbeatAt !== 'number' || prev.pid === me) return null
  const ended = exit && exit.pid === prev.pid ? exit.how : undefined
  if (ended === 'quit') return null
  const at = new Date(prev.heartbeatAt).toISOString()
  const how =
    ended === 'windows-shutdown'
      ? `Windows shut down or restarted while Evani.App was running (last sign of life ${at})`
      : prev.heartbeatAt < bootAt
        ? `The PC restarted or lost power while Evani.App was running: last sign of life ${at}, Windows started ${new Date(bootAt).toISOString()}`
        : `Evani.App ended without closing normally (crashed or was ended) at about ${at}`
  const doing = prev.activities
    .slice(-12)
    .map((a) => `${new Date(a.at).toISOString().slice(11, 19)} ${a.what}`)
    .join(' | ')
  const list = Array.isArray(prev.stalls) ? prev.stalls : []
  const stalls = list.length ? ` Stalls before that: ${list.map((s) => `${new Date(s.from).toISOString().slice(11, 19)} ${Math.round(s.ms / 1000)}s`).join(', ')}.` : ''
  if (!Array.isArray(prev.activities)) prev.activities = []
  // The Browser tab's last steps, when the general list no longer shows them all.
  const shown = new Set(prev.activities.slice(-12).map((a) => `${a.at}|${a.what}`))
  const browserOnly = (Array.isArray(prev.browser) ? prev.browser : []).filter((a) => a && typeof a.at === 'number' && !shown.has(`${a.at}|${a.what}`)).slice(-6)
  const browser = browserOnly.length ? ` Earlier Browser tab steps: ${browserOnly.map((a) => `${new Date(a.at).toISOString().slice(11, 19)} ${a.what}`).join(' | ')}.` : ''
  return `${how}.${stalls} Last things it was doing: ${doing || 'nothing recorded'}${browser}`
}

// ---- The log ----

// Which files to move when the log is full: health.2.log goes, health.1.log
// becomes health.2.log, health.log becomes health.1.log.
export function rotation(file: string, keep = LOG_KEEP): { drop: string; moves: [string, string][] } {
  const nth = (i: number) => (i === 0 ? file : file.replace(/\.log$/, `.${i}.log`))
  const moves: [string, string][] = []
  for (let i = keep - 2; i >= 0; i--) moves.push([nth(i), nth(i + 1)])
  return { drop: nth(keep - 1), moves }
}

export function logLine(kind: string, data: unknown, at: number): string {
  return `${new Date(at).toISOString()} ${kind} ${typeof data === 'string' ? data : JSON.stringify(data)}\n`
}

// The log's size without asking the disk before every line (several thousand lines a
// day): one look, then the bytes written are added; a fresh look every `every` lines,
// or after anything went wrong, keeps it honest.
export const LOG_RESTAT_LINES = 200
export function logSizer(max = LOG_MAX_BYTES, every = LOG_RESTAT_LINES) {
  let bytes = -1 // not known
  let lines = 0
  return {
    needsSize(): boolean { return bytes < 0 || lines >= every },
    // true: rotate before writing the next line. `size` reads the file's size (0 if missing).
    full(size: () => number): boolean {
      if (bytes < 0 || lines >= every) {
        bytes = size()
        lines = 0
      }
      return bytes > max
    },
    wrote(n: number): void {
      if (bytes < 0) return
      bytes += n
      lines++
    },
    rotated(): void {
      bytes = 0
      lines = 0
    },
    forget(): void {
      bytes = -1
    }
  }
}
