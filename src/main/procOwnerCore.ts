// Process ownership through evani-owner and evani-launch (rust-shell/procown;
// the design is rust-shell/DECISIONS.md, Stage 1b, E1–E13). No Electron here:
// procOwner.ts and processJob.ts use it, and the tests run it in Node.
//
//   - Where the two programs are: what Restart & update built (out/bin/
//     procown.json names the folder), then an installed copy's resources/bin,
//     then a developer's rust-shell/target/release.
//   - How a provider CLI is started owned: the Agent SDK runs evani-launch as
//     its "claude" program, with `--app-job A --job S -- <claude>` in front of
//     its own arguments (Windows), or `--marker <app>:<id> -- <claude>` (macOS:
//     the launcher leads the session's process group and becomes the CLI).
//   - The deny-list's hook answer, and which steps it is asked about.
//   - The processes list's session rows, from the owner's `sessions` answer.

import path from 'node:path'
import type { ProcSession } from '../shared/procs'
import type { DenyDecision } from './processJobCore'
import { insideProject, stepCategory } from '../shared/safety'
import { gateOf } from '../shared/bypassGate'
import { stillAsks, type BypassAsks } from '../shared/bypass'

export const OWNER_ANSWER_MS = 3000 // the deny-list's and admission's wait for the owner; then the step goes ahead
export const OWNER_RETRY_ANSWER_MS = 12_000 // a Codex step's second ask after no answer (codexGuardCore.ts codexSafetyListHook)
export const MANIFEST_NAME = 'procown.json'

export interface OwnerBinaries {
  owner: string
  launcher: string
  from: 'test' | 'update' | 'installed' | 'dev'
}

export const binaryNames = (platform: NodeJS.Platform) => {
  const exe = platform === 'win32' ? '.exe' : ''
  return { owner: `evani-owner${exe}`, launcher: `evani-launch${exe}` }
}

// out/bin/procown.json, written by Restart & update (scripts/updater.mjs): the
// folder (named by the build's hash, so a running copy is never overwritten).
export interface BinManifest {
  version: number
  dir: string
}

export function parseBinManifest(text: string | null): BinManifest | null {
  if (!text) return null
  try {
    const j = JSON.parse(text) as Partial<BinManifest>
    return j && j.version === 1 && typeof j.dir === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(j.dir) ? { version: 1, dir: j.dir } : null
  } catch {
    return null
  }
}

export interface FindOptions {
  platform: NodeJS.Platform
  outBin: string // <out>/bin
  resourcesBin?: string // an installed copy's resources/bin
  repoDir: string // the app's folder (rust-shell/target/release below it)
  override?: string // tests: a folder holding both
  exists: (file: string) => boolean
  readText: (file: string) => string | null
}

// The first place that has both programs, or null (today's behaviour then, with a warning).
export function findOwnerBinaries(o: FindOptions): OwnerBinaries | null {
  const names = binaryNames(o.platform)
  const both = (dir: string, from: OwnerBinaries['from']): OwnerBinaries | null => {
    const owner = path.join(dir, names.owner)
    const launcher = path.join(dir, names.launcher)
    return o.exists(owner) && o.exists(launcher) ? { owner, launcher, from } : null
  }
  if (o.override) return both(o.override, 'test')
  const m = parseBinManifest(o.readText(path.join(o.outBin, MANIFEST_NAME)))
  return (
    (m ? both(path.join(o.outBin, m.dir), 'update') : null) ??
    (o.resourcesBin ? both(o.resourcesBin, 'installed') : null) ??
    both(path.join(o.repoDir, 'rust-shell', 'target', 'release'), 'dev')
  )
}

// The job names, exactly as procown/src/owner.rs makes them.
export const appJobName = (appPid: number) => `Local\\EvaniApp-${Math.trunc(appPid)}`
export const sessionJobName = (appPid: number, id: string) => `Local\\EvaniSession-${Math.trunc(appPid)}-${id.replace(/[^A-Za-z0-9_-]/g, '_')}`

// A fresh session id (letters, digits and -, as the owner's protocol allows).
export const newSessionId = (now: number, random: () => number = Math.random): string =>
  `s${now.toString(36)}-${Math.floor(random() * 36 ** 6)
    .toString(36)
    .padStart(6, '0')}`

// A program the launcher can start directly: a native binary (the SDK runs
// .js/.ts CLIs through node, which this path doesn't cover).
export function isNativeProgram(file: string, platform: NodeJS.Platform): boolean {
  if (!file || !path.isAbsolute(file)) return false
  if (platform === 'win32') return /\.exe$/i.test(file)
  return !/\.(?:[cm]?js|tsx?|jsx|sh|cmd|bat)$/i.test(file)
}

// What goes in front of the program's own arguments (the SDK appends its own after these).
// `belowNormal` (Windows): the launcher lowers the program's priority before
// it runs, so all it starts inherits it (a chat's work, workPriority.ts).
// `smooth` (Windows): the work job and quiet flags (smoothDesktopCore.ts smoothLaunchFlags).
export function launchArgs(o: { platform: NodeJS.Platform; appPid: number; id: string; program: string; programArgs?: string[]; belowNormal?: boolean; smooth?: string[] }): string[] {
  const tail = ['--', o.program, ...(o.programArgs ?? [])]
  if (o.platform === 'win32')
    return ['--app-job', appJobName(o.appPid), '--job', sessionJobName(o.appPid, o.id), ...(o.belowNormal ? ['--below-normal'] : []), ...(o.smooth ?? []), ...tail]
  return ['--marker', `${Math.trunc(o.appPid)}:${o.id}`, ...tail]
}

// What Electron tells the owner about a session (never a token or a secret).
export interface SessionMeta {
  name: string // e.g. "Evani.App · orchestrator", "EVANI AI", "App Studio edit"
  provider: 'claude' | 'codex'
  account: string // the signed-in account's label, as Settings shows it
  project: string // the project folder (the deny-list's "inside the project")
  projectId: string
  bypass: boolean
  kind: string // orchestrator, chat, assistant, studio, prompt, login
}

export const prepareCommand = (id: string, meta: SessionMeta): string => `prepare ${id} ${JSON.stringify(meta).replace(/[\r\n]/g, ' ')}`

// ---- The deny-list (procown/src/policy.rs), asked first in every PreToolUse ----

export type DenyStep = { kind: 'command'; text: string } | { kind: 'read' | 'write' | 'delete'; path: string }

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

// The step a tool call takes, or null when the deny-list has nothing to say about it.
export function stepOf(toolName: unknown, input: any): DenyStep | null {
  const tool = String(toolName ?? '')
  if (tool === 'Bash' || tool === 'PowerShell') {
    const text = String(input?.command ?? '')
    return text.trim() ? { kind: 'command', text: text.slice(0, 20_000) } : null
  }
  const file = String(input?.file_path ?? input?.notebook_path ?? input?.path ?? '')
  if (!file) return null
  if (EDIT_TOOLS.has(tool)) return { kind: 'write', path: file }
  if (tool === 'Read') return { kind: 'read', path: file }
  return null
}

export const checkCommand = (req: string, id: string, step: DenyStep, project: string): string =>
  `check ${req} ${id} ${JSON.stringify({ ...step, project }).replace(/[\r\n]/g, ' ')}`

// The list's "outside the project folder" asks (edit-outside, delete-outside) read a command's
// paths from the project folder and don't know Git Bash's drive paths, so ordinary commands in the
// project asked for an Allow card: `cd platform; … > ../.tmp/x` (that's the project's own .tmp),
// or `cat > /c/VibeArea/<project>/file`. Such an ask is checked again here with Evani.App's own
// rules (src/shared/safety.ts, which follow cd and know /c/ paths) and dropped only when:
//   - it is one of those two rules, on a Bash or PowerShell command (never a block, never another rule);
//   - the command names no shell variable or substitution ($1, $OUT, $(…), %X%) that could hide a path;
//   - Evani.App's rules call it an ordinary command in the project: nothing outside the folder,
//     nothing that can't be undone or goes outward (deleting, pushing, publishing, deploying,
//     uploading, sending, paying all keep their card), nothing from the internet.
// On Bypass permissions (`bypass`), every ask on the list (these two and any rule you added) stands
// only when the Bypass gate would ask anyway and you kept that ask on (publishing live or making a
// payment: src/shared/bypassGate.ts, bypass.ts stillAsks): listings, reads, edits, copies and deletes
// anywhere go ahead, as the user asked for Bypass. Blocks always stand (they refuse without a card).
// Everything else the list says stands as it is.
const RECHECKED_RULES = new Set(['edit-outside', 'delete-outside'])
const HIDDEN_PATH = /\$(\{?[A-Za-z_]|\d|\(|@|\*)|%[A-Za-z_][A-Za-z0-9_]*%|`/

export function denyDecisionStands(d: DenyDecision | null, toolName: unknown, input: any, project: string, bypass = false, asks?: BypassAsks): boolean {
  if (!d || d.action !== 'ask') return true
  const tool = String(toolName ?? '')
  if (bypass) return stillAsks(gateOf(tool, input, project), asks)
  if (!RECHECKED_RULES.has(d.rule ?? '')) return true
  // An edit in one of the project's work folders (a helper's worktree, the dev work folder: safety.ts insideProject)
  // is the project's own work, not an edit outside it.
  if (d.rule === 'edit-outside' && EDIT_TOOLS.has(tool)) {
    const file = String(input?.file_path ?? input?.notebook_path ?? '')
    return !(file && /^[a-z]:[\\/]|^\\\\/i.test(file) && insideProject(project, file))
  }
  if (tool !== 'Bash' && tool !== 'PowerShell') return true
  const command = String(input?.command ?? '')
  if (!command.trim() || HIDDEN_PATH.test(command)) return true
  return stepCategory(tool, { command }, project).category !== 'command'
}

// The hook's answer: block refuses the step, ask makes Claude Code ask (even on
// Bypass: its usual permission card shows), allow says nothing (the other
// hooks and Claude Code's own permission rules still decide).
export function denyHookAnswer(d: DenyDecision | null): Record<string, unknown> {
  if (!d || d.action === 'allow') return {}
  const what = d.label || 'a step on Evani.App’s safety list'
  if (d.action === 'block')
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `Blocked by Evani.App's safety list (it applies even on Bypass): ${what}. Don't try another way round it; if the user needs this, tell them what and why so they can do it or change the list.`
      }
    }
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: `Evani.App's safety list asks first: ${what}.` } }
}

// ---- Session rows (the processes list) ----

const STATES = new Set(['starting', 'running', 'paused', 'stopping', 'stopped', 'exited'])

// One row from the owner's view. `cores`: this PC's, so CPU reads as % of the whole PC (as the other rows do).
export function sessionRow(v: any, cores: number, appName: string): ProcSession | null {
  if (!v || typeof v.id !== 'string' || !v.id) return null
  const state = STATES.has(v.state) ? v.state : 'running'
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0)
  const pid = num(v.pid) || undefined
  return {
    id: v.id,
    name: String(v.name || 'A session').slice(0, 120),
    provider: v.provider === 'codex' ? 'codex' : 'claude',
    account: String(v.account || '').slice(0, 120),
    ...(v.projectId ? { projectId: String(v.projectId) } : {}),
    kind: String(v.kind || ''),
    bypass: !!v.bypass,
    ...(pid ? { pid } : {}),
    parent: v.job ? `${appName} (its session job)` : `${appName} (process group)`,
    state,
    startedAt: num(v.startedMs),
    lastOutputAt: num(v.lastOutputMs),
    waiting: !!v.waiting,
    possiblyStuck: !!v.possiblyStuck,
    processes: num(v.processes),
    children: num(v.children),
    memory: num(v.mem),
    cpu: Math.round(num(v.cpu) / 10 / Math.max(1, cores)),
    kept: !!v.kept
  }
}

// The facts only Electron has, sent with each `sessions` request (the stuck flag's inputs).
export const sessionsCommand = (req: string, facts: Record<string, { lastOutputMs: number; waiting: boolean }>): string => `sessions ${req} ${JSON.stringify(facts)}`

// ---- Ended sessions (kept a week, for their Log) ----

export const RECENT_MAX = 20
export const RECENT_KEEP_MS = 7 * 24 * 3600_000

const endedRow = (s: ProcSession, at: number): ProcSession => ({
  ...s,
  state: 'exited',
  endedAt: at,
  waiting: false,
  possiblyStuck: false,
  processes: 0,
  children: 0,
  memory: 0,
  cpu: 0,
  kept: false
})

const trimRecent = (list: ProcSession[], now: number): ProcSession[] =>
  list
    .filter((r) => now - (r.endedAt ?? 0) < RECENT_KEEP_MS)
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
    .slice(0, RECENT_MAX)

// The rows listed before and not now have ended: added to the ended list (newest first).
export function endedSessions(prev: readonly ProcSession[], next: readonly ProcSession[], recent: readonly ProcSession[], now: number): ProcSession[] {
  const still = new Set(next.map((s) => s.id))
  const fresh = prev.filter((s) => !still.has(s.id)).map((s) => endedRow(s, now))
  const seen = new Set(fresh.map((s) => s.id))
  return trimRecent([...fresh, ...recent.filter((r) => !still.has(r.id) && !seen.has(r.id))], now)
}

const keepFields = (s: ProcSession) => ({
  id: s.id,
  name: s.name,
  provider: s.provider,
  account: s.account,
  ...(s.projectId ? { projectId: s.projectId } : {}),
  kind: s.kind,
  bypass: s.bypass,
  ...(s.pid ? { pid: s.pid } : {}),
  startedAt: s.startedAt,
  ...(s.endedAt ? { endedAt: s.endedAt } : {})
})

// What is kept on disk: the ended sessions, and the running ones (after a crash, they have ended too).
export const recentText = (live: readonly ProcSession[], ended: readonly ProcSession[], now: number): string =>
  JSON.stringify({ version: 1, savedAt: now, live: live.map(keepFields), ended: ended.map(keepFields) })

// Read back at the next start: everything in it has ended by now (the ones
// running then, at the last time Evani.App wrote the file).
export function parseRecent(text: string | null, now: number): ProcSession[] {
  let j: any
  try {
    j = JSON.parse(text ?? '')
  } catch {
    return []
  }
  if (!j || j.version !== 1) return []
  const savedAt = Number(j.savedAt) || 0
  const rows = (list: unknown, at: (r: any) => number) =>
    (Array.isArray(list) ? list : [])
      .map((r) => {
        const s = sessionRow({ ...r, startedMs: r?.startedAt, job: 1 }, 1, 'Evani.App')
        return s ? endedRow(s, at(r)) : null
      })
      .filter((s): s is ProcSession => !!s && s.endedAt! > 0)
  return trimRecent([...rows(j.live, () => savedAt), ...rows(j.ended, (r) => Number(r?.endedAt) || savedAt)], now)
}

// ---- A session's log, in words (the Log button) ----

// The owner writes one JSON object per line (procown/src/sessionlog.rs):
// {"command":{"text":…,"decision":…},"ts":…}. Where: <owner data>/session-logs/<id>.jsonl.
export const sessionLogName = (id: string): string => `${id.replace(/[^A-Za-z0-9_-]/g, '_')}.jsonl`

export interface LogHead {
  name: string
  provider: 'claude' | 'codex'
  account: string
  project?: string
  // More lines from Evani.App's own logs (desktop app steps), merged in by time.
  extra?: { at: number; text: string }[]
}

const PROVIDER_WORDS: Record<string, string> = { claude: 'Claude Code', codex: 'Codex' }
const DECISION_WORDS: Record<string, string> = { block: '  [blocked by the safety list]', ask: '  [the safety list asked you first]' }
const INDENT = ' '.repeat(23) // under the text, past the time

function stamp(ms: number): string {
  if (!ms) return ' '.repeat(19)
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

const count = (n: unknown, one: string) => `${Number(n) || 0} ${one}${Number(n) === 1 ? '' : 'es'}`

function entryWords(e: Record<string, any>): string | null {
  const kind = Object.keys(e).find((k) => k !== 'ts')
  if (!kind) return null
  const v = e[kind] && typeof e[kind] === 'object' ? e[kind] : {}
  const decided = DECISION_WORDS[String(v.decision)] ?? ''
  switch (kind) {
    case 'started':
      return `Started ${path.basename(String(v.program || 'the CLI'))}${v.pid ? ` (process ${v.pid})` : ''}${v.bypass ? ', Bypass on' : ''}`
    case 'command':
      return `Ran: ${String(v.text ?? '').trim()}${decided}`
    case 'file-change':
      return `${v.change === 'read' ? 'Read' : v.change === 'delete' ? 'Deleted' : 'Changed'}: ${String(v.path ?? '')}${decided}`
    case 'paused':
      return `Paused (${count(v.processes, 'process')})`
    case 'resumed':
      return `Resumed (${count(v.processes, 'process')})`
    case 'stopped':
      return `Stopped (${String(v.by || 'Stop')}): ${count(v.ended, 'process')} ended${Number(v.remaining) ? `, ${v.remaining} couldn't be ended` : ', nothing of it left running'}`
    case 'exited':
      return `Ended${typeof v.code === 'number' ? ` (exit code ${v.code})` : ''}`
    default:
      return null
  }
}

// The log as plain text: a short heading, then one line per entry with its time
// (a long command keeps its own lines, indented under it).
export function sessionLogText(jsonl: string, head: LogHead): string {
  const out = [
    `Session: ${head.name}`,
    `${PROVIDER_WORDS[head.provider] ?? head.provider}${head.account ? ` · ${head.account}` : ''}`,
    ...(head.project ? [`Project folder: ${head.project}`] : []),
    `Every command it ran and every file it read or changed${head.extra?.length ? ', and every step it took in a desktop app' : ''}, as Evani.App saw them, with what the safety list decided.`,
    ''
  ]
  const rows: { at: number; text: string }[] = []
  for (const raw of jsonl.split(/\r?\n/)) {
    if (!raw.trim()) continue
    let e: unknown
    try {
      e = JSON.parse(raw)
    } catch {
      continue
    }
    if (!e || typeof e !== 'object') continue
    const text = entryWords(e as Record<string, any>)
    if (!text) continue
    rows.push({ at: Number((e as any).ts) || 0, text })
  }
  if (head.extra?.length) {
    // The owner's own order is kept; desktop steps slot in by time.
    const merged = [...rows.map((r, i) => ({ ...r, i })), ...head.extra.map((r, i) => ({ ...r, i: rows.length + i }))]
    merged.sort((a, b) => (a.at && b.at ? a.at - b.at : 0) || a.i - b.i)
    rows.splice(0, rows.length, ...merged.map(({ at, text }) => ({ at, text })))
  }
  for (const r of rows) {
    const lines = r.text.split(/\r?\n/)
    out.push(`${stamp(r.at)}    ${lines[0]}`, ...lines.slice(1).map((l) => `${INDENT}${l}`))
  }
  if (!rows.length) out.push('Nothing recorded yet.')
  return `${out.join('\r\n')}\r\n`
}

// ---- Starting under load (P7; the owner decides, chat.ts waits) ----

export const ADMIT_FRESH_MS = 60_000 // an older "wait" isn't trusted: the start asks again
export const ADMIT_POLL_MS = 5000 // a waiting start asks again this often
export const LOAD_WAIT_MS = 3 * 60_000 // a busy PC holds a start this long at most; then it starts with a note
export const OWNER_START_WAIT_MS = 15_000 // the process helper still starting: wait this long for it at most

// What a waiting start says. `go`: it has waited long enough for a busy PC and
// starts anyway (the ceiling of 12 never lets one through).
export function admissionWords(reason: string, waitedMs: number, loadWaitMs = LOAD_WAIT_MS): { kind: 'ceiling' | 'load'; go: boolean; text: string } {
  const why = (reason || 'there isn’t room').trim().replace(/[.\s]+$/, '')
  if (/sessions are already running/i.test(why)) return { kind: 'ceiling', go: false, text: `Waiting to start: ${why}. It starts by itself when one ends; nothing running is stopped.` }
  if (waitedMs >= loadWaitMs) return { kind: 'load', go: true, text: `Starting anyway after ${Math.round(loadWaitMs / 60_000)} minutes: ${why}.` }
  return { kind: 'load', go: false, text: `Waiting to start: ${why}. It starts by itself when there’s room (within ${Math.round(loadWaitMs / 60_000)} minutes); nothing running is stopped.` }
}

// ---- Pausing one job's processes (jobFreeze.ts) ----

export function freezeCommand(req: string, action: 'suspend' | 'resume', procs: readonly { pid: number; created: string }[]): string | null {
  const list = procs.filter((p) => Number.isInteger(p.pid) && p.pid > 4 && /^\d{1,20}$/.test(p.created)).map((p) => `${p.pid}:${p.created}`)
  return list.length ? `freeze ${req} ${action} ${list.join(',')}` : null
}
