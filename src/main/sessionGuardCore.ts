// One chat, one app. The Evani.App Beta runs next to the main Evani.App
// (sideBySide.ts) and both use the same Claude account folder, so they share
// every chat's history. Two Claude processes on one conversation can mix up
// its history or run the same work twice, so before a chat starts, each app
// checks that the other one isn't running it:
//  - the other app's list of live sessions (process-owner/recent-sessions.json,
//    which every version of Evani.App writes), by project, when that process
//    still runs;
//  - any running process that resumes this conversation (--resume or
//    --session-id with its id), apart from this app's own. This works even when
//    the other app's list is old or missing.
// This app's own processes are the ones in its list and everything started
// under them or under this app itself (the launcher next to each Claude
// process carries the same command line, and a chat just stopped, e.g. to
// switch accounts, may still be closing as it starts again).
// A data folder that is this app's own under another name (after the
// switch-over, "Evani.App Beta" and "VibeDeck" are links to "Evani.App") is
// not another app.
// sessionGuard.ts gathers the facts; chat.ts asks before it starts a chat.
// No Electron here (tests/sessionGuard.test.mjs).

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export interface LiveEntry {
  projectId: string
  pid: number
  provider?: string
}

export interface ProcFact {
  pid: number
  name: string
  cmd: string
  ppid?: number // the process that started it
  startMs?: number // when it started (a parent number counts only for an older process)
}

export const OPEN_IN_MAIN = 'This chat is open in Evani.App. Use it there, or close it there first.'
export const OPEN_IN_BETA = 'This chat is open in Evani.App Beta. Use it there, or close it there first.'
export const CHECK_FAILED = 'Evani.App Beta couldn’t check whether this chat is open in Evani.App, so it didn’t start it. Try again in a moment.'

// The main app's data folders (now and its old name) and the Beta's default one.
export const MAIN_FOLDERS = ['Evani.App', 'VibeDeck'] as const
export const BETA_FOLDER = 'Evani.App Beta'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function validSessionId(id: string | undefined | null): id is string {
  return typeof id === 'string' && UUID.test(id)
}

// A folder's real place (through links and junctions), for comparing.
function realPlace(p: string): string {
  try {
    return path.resolve(fs.realpathSync.native(p)).toLowerCase()
  } catch {
    return path.resolve(p).toLowerCase()
  }
}

// The data folders of the other app, next to this one's (`userData`): the main
// app's for the Beta, the Beta's for the main app. Only those that exist, and
// not this app's own folder under another name (a link to it), each folder once.
export function otherAppFolders(
  userData: string,
  sideBySide: boolean,
  exists: (p: string) => boolean = fs.existsSync,
  real: (p: string) => string = realPlace
): string[] {
  const appData = path.dirname(userData)
  const seen = new Set([path.resolve(userData).toLowerCase(), real(userData)])
  const names: readonly string[] = sideBySide ? MAIN_FOLDERS : [BETA_FOLDER]
  const out: string[] = []
  for (const p of names.map((n) => path.join(appData, n))) {
    if (seen.has(path.resolve(p).toLowerCase()) || !exists(p)) continue
    const where = real(p)
    if (seen.has(where)) continue
    seen.add(where)
    out.push(p)
  }
  return out
}

// The live sessions in an app's recent-sessions.json (procManager.ts).
export function parseLive(text: string | null | undefined): LiveEntry[] {
  if (!text) return []
  try {
    const live = JSON.parse(text)?.live
    if (!Array.isArray(live)) return []
    return live
      .filter((e) => e && typeof e.projectId === 'string' && e.projectId && Number.isInteger(e.pid) && e.pid > 0)
      .map((e) => ({ projectId: e.projectId, pid: e.pid, ...(typeof e.provider === 'string' ? { provider: e.provider } : {}) }))
  } catch {
    return []
  }
}

// Whether a command line resumes (or starts) this conversation.
export function resumesSession(cmd: string, sessionId: string): boolean {
  if (!validSessionId(sessionId) || !cmd) return false
  const id = sessionId.toLowerCase()
  for (const m of cmd.matchAll(/--(?:resume|session-id)(?:=|\s+)"?([0-9a-f-]{36})/gi)) if (m[1].toLowerCase() === id) return true
  return false
}

const CLAUDE_LIKE = /claude|node/i

// Whether a process is this app's: one of `own`, or started (at any depth)
// under one of them. A parent's number counts only when that process is still
// there and started before its child (a number of a process that has ended may
// belong to another one now).
export function ownedHere(p: ProcFact, byPid: ReadonlyMap<number, ProcFact>, own: ReadonlySet<number>): boolean {
  let cur: ProcFact | undefined = p
  const seen = new Set<number>()
  while (cur && !seen.has(cur.pid) && seen.size < 64) {
    if (own.has(cur.pid)) return true
    seen.add(cur.pid)
    if (!cur.ppid || cur.ppid === cur.pid) return false
    const parent = byPid.get(cur.ppid)
    if (!parent) return false
    if (parent.startMs && cur.startMs && parent.startMs > cur.startMs) return false
    cur = parent
  }
  return false
}

// Why this chat is busy elsewhere, or null when it's free to start here.
// `selfPid`: this app's own (main) process; whatever runs under it is its own.
export function sessionInUse(o: {
  projectId: string
  sessionId?: string
  otherLive: readonly LiveEntry[]
  procs: readonly ProcFact[]
  ownPids: ReadonlySet<number>
  selfPid?: number
}): 'live-list' | 'process' | null {
  const byPid = new Map(o.procs.map((p) => [p.pid, p]))
  const own = new Set(o.ownPids)
  if (o.selfPid && o.selfPid > 0) own.add(o.selfPid)
  const mine = (p: ProcFact) => ownedHere(p, byPid, own)
  for (const e of o.otherLive) {
    if (e.projectId !== o.projectId || own.has(e.pid)) continue
    if (e.provider && e.provider !== 'claude') continue // Codex keeps its conversations apart
    const p = byPid.get(e.pid)
    if (p && CLAUDE_LIKE.test(p.name) && !mine(p)) return 'live-list'
  }
  if (validSessionId(o.sessionId)) for (const p of o.procs) if (resumesSession(p.cmd, o.sessionId) && !mine(p)) return 'process'
  return null
}

// ---- Looking at the running processes ----

export const SCAN_END = 'EVANI-SCAN-END'

// Windows: every process with its parent and start time (to tell this app's
// own from the other's), and the command line of those that mention the
// conversation or have one of `pids`. Run with -EncodedCommand, so the id never
// shows in this script's own command line (and the script skips itself anyway).
// A line: pid, parent pid, start (ms), name, command line (tab-separated).
export function scanScript(sessionId: string | undefined, pids: readonly number[]): string {
  const sid = validSessionId(sessionId) ? sessionId : ''
  const list = pids.filter((p) => Number.isInteger(p) && p > 0).join(',')
  return [
    "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'",
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
    `$sid='${sid}'`,
    `$pids=@(${list})`,
    '$TAB=[char]9',
    'foreach ($p in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name,CommandLine) {',
    '  if ($p.ProcessId -eq $PID) { continue }',
    '  $c=[string]$p.CommandLine',
    '  $hit = ($sid -and $c.IndexOf($sid, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or ($pids -contains [int]$p.ProcessId)',
    "  $cl = if ($hit) { $c -replace '[\\t\\r\\n]',' ' } else { '' }",
    '  $st = 0; if ($p.CreationDate) { try { $st = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() } catch { $st = 0 } }',
    "  [Console]::Out.WriteLine([string]$p.ProcessId+$TAB+[string]$p.ParentProcessId+$TAB+[string]$st+$TAB+($p.Name -replace '[\\t\\r\\n]',' ')+$TAB+$cl)",
    '}',
    `[Console]::Out.WriteLine('${SCAN_END}')`
  ].join('\n')
}

const posInt = (v: string | undefined): number | undefined => {
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : undefined
}

// The scan's lines; null when it didn't finish (then nothing is known).
export function parseScan(text: string): ProcFact[] | null {
  const lines = text.split(/\r?\n/)
  if (!lines.some((l) => l.trim() === SCAN_END)) return null
  const out: ProcFact[] = []
  for (const line of lines) {
    const [pid, ppid, start, name, ...rest] = line.split('\t')
    const n = posInt(pid)
    if (!n || name === undefined) continue
    const parent = posInt(ppid)
    const startMs = posInt(start)
    out.push({ pid: n, name, cmd: rest.join('\t'), ...(parent ? { ppid: parent } : {}), ...(startMs ? { startMs } : {}) })
  }
  return out
}

// macOS and Linux: every process (pid, parent pid, name, command line).
export function parsePs(text: string): ProcFact[] {
  const out: ProcFact[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line)
    if (m) out.push({ pid: Number(m[1]), name: path.basename(m[3]), cmd: m[4], ...(Number(m[2]) > 0 ? { ppid: Number(m[2]) } : {}) })
  }
  return out
}

// The processes that matter for the check. Throws when it can't look.
export function scanProcesses(sessionId: string | undefined, pids: readonly number[], timeoutMs = 20_000): Promise<ProcFact[]> {
  return new Promise((resolve, reject) => {
    if (process.platform === 'win32') {
      const encoded = Buffer.from(scanScript(sessionId, pids), 'utf16le').toString('base64')
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
        (err, stdout) => {
          const facts = parseScan(String(stdout ?? ''))
          if (facts) resolve(facts)
          else reject(err ?? new Error('The process check did not finish.'))
        }
      )
      return
    }
    execFile('ps', ['-axww', '-o', 'pid=,ppid=,comm=,args='], { windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(parsePs(String(stdout)).filter((p) => p.pid !== process.pid))
    })
  })
}
