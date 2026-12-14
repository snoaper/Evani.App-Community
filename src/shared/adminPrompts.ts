// "Approve Windows admin prompts for jobs" (Settings › Safety & working alone; the owner's request and card
// answer, 2026-11-17; SAFE-33). The plain parts, shared by the main process, the Settings screen and the tests:
//
//   - the switch: off by default and for this PC only. It is saved in settings.json bound to this PC's name and
//     Windows user (adminPromptsOn), so a settings file copied to another PC reads as off there. Only its own
//     channel turns it on (src/main/adminPrompts.ts): Settings' general save never carries it.
//   - whether it can work here (availabilityOf, from the helper's own probe): Windows only, an administrator
//     account with Windows' normal admin prompts, Evani.App itself not running as administrator, and Windows'
//     newer "Administrator protection" off (with it on, Windows asks for a PIN or fingerprint for every admin
//     step, and nothing may change that).
//   - the deny list (adminDenyList.json, also read by the helper itself: rust-shell/admin/src/deny.rs): commands
//     that are never run as administrator (refuse), and ones that get Windows' own prompt for that command alone
//     (windows-prompt), never the one session yes.
//   - the admin log's lines (written by the helper where agents can't change them; Evani.App's own refusals,
//     which never reach the helper, in its own log) and the words the screen shows.
//
// Electron-free, so tests/adminPrompts.test.mjs runs it in Node.

import denyJson from './adminDenyList.json' with { type: 'json' }
import { z } from 'zod'

// ---- Words ----

export const ADMIN_SWITCH_LABEL = 'Approve Windows admin prompts for jobs'
// One short line on the switch (S3); the rest is under its "More".
export const ADMIN_SWITCH_WARNING =
  'Jobs could then change system settings and install programs without asking you each time, and while it’s on any program running as you could try to use it. Every admin command is logged; risky ones still ask.'
// Under "More" (S2's limit, said plainly).
export const ADMIN_SAME_PROMPT_LIMIT =
  'A program running as you could also show this same Windows prompt itself, and one that can tamper with Evani.App’s own programs could even get past the helper’s checks. A job’s first admin command can also bring this prompt up at a moment you didn’t choose. Say yes only when you have just switched this on, or a job of yours needs admin rights; otherwise answer No.'
export const ADMIN_SELF_BUILT =
  'This copy of Evani.App was built on this PC and isn’t signed, so Windows’ prompt names the helper’s publisher as “Unknown publisher”.'
// The words Windows' own prompt carries in its details (M1): always Evani.App's, never a job's.
export const ADMIN_SESSION_ABOUT = 'Admin commands for your Evani.App jobs, until you switch this off or quit'
export const ADMIN_SETUP_ABOUT = 'Set up this PC once: firewall permissions for the programs your jobs use'
// What Windows' prompt shows in its details, at most (the helper cuts at the same number: proto.rs ABOUT_MAX).
export const ADMIN_ABOUT_MAX = 600
const riskyAboutFull = (why: string, command: string): string => `ONE risky admin command (${why}): ${String(command ?? '').replace(/\s+/g, ' ').trim()}`
/** The details of Windows' prompt for ONE risky command: Evani.App's own description and the command itself. */
export function riskyAbout(why: string, command: string): string {
  return riskyAboutFull(why, command).slice(0, ADMIN_ABOUT_MAX)
}
/**
 * Whether the whole command fits in Windows' prompt's details (R3). A command that doesn't is never sent to a prompt that
 * would show only part of it: it is refused in plain words (ADMIN_TOO_LONG_RULE), because the owner must see all of
 * what he says yes to.
 */
export function riskyAboutFits(why: string, command: string): boolean {
  return riskyAboutFull(why, command).length <= ADMIN_ABOUT_MAX
}
export const ADMIN_TOO_LONG_RULE = 'too-long-to-show'
export const adminTooLongWhy = (why: string): string =>
  `it is on the list of risky commands (${why}), and Windows’ prompt can show only the first ${ADMIN_ABOUT_MAX} characters, so the owner could not see all of it before saying yes`
export const ADMIN_SWITCH_DESCRIPTION =
  'Each job that needs admin rights asks you first, here or on your phone; your yes covers its admin steps until it ends (at most 8 hours), with one Windows yes each time Evani.App starts. This PC only.'
export const ADMIN_NOT_COVERED =
  'Not covered, and never clicked for you: SmartScreen (“Windows protected your PC”), virus-scanner warnings, and sign-in or password prompts.'
export const ADMIN_SETUP_LABEL = 'Set up this PC once'
export const ADMIN_SETUP_DESCRIPTION =
  'One Windows yes lets the programs jobs use (Node, Python) accept connections from your home network, so the firewall’s “allow access” pop-up doesn’t appear. Jobs also keep their test servers to this PC and install programs for you only, which needs no admin.'
export const ADMIN_LOG_LABEL = 'Admin log'
export const ADMIN_LOG_DESCRIPTION =
  'Every command a job ran as administrator, each one Evani.App refused and each No you gave Windows. Jobs can’t change the helper’s log; Evani.App’s own notes are kept in its data folder, and copied into the helper’s log when its next session starts.'

// A session no job's yes holds ends after this long without a request (the owner's card, 17 Nov: "about 30–60
// minutes"). Since 18 Nov a job's end ends it instead while a job's yes is live (adminJobs.ts); the helper's own
// last-resort end is then a little past the longest yes (ADMIN_IDLE_MAX, the same as proto.rs JOB_IDLE_MAX_MIN).
export const ADMIN_IDLE_MINUTES = 45
export const ADMIN_IDLE_MIN = 30
export const ADMIN_IDLE_MAX = 8 * 60 + 15
export const idleMinutesOf = (v: unknown): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : ADMIN_IDLE_MINUTES
  return Math.min(ADMIN_IDLE_MAX, Math.max(ADMIN_IDLE_MIN, n))
}

// One command's limits.
export const ADMIN_COMMAND_MAX = 8000 // characters
export const ADMIN_TIMEOUT_DEFAULT_MIN = 10
export const ADMIN_TIMEOUT_MAX_MIN = 30

// ---- The switch (settings.json `adminPrompts`, this PC only) ----

export const AdminPromptsSetting = z
  .object({
    on: z.boolean(),
    pc: z.string().min(1).max(300), // pcIdOf: this PC's name and Windows user, lower-cased
    at: z.number().int().nonnegative().optional(), // when it was last switched (ms)
    // The phones paired when it was switched on (S8 of the 18 Nov review): only these may answer one always-ask command;
    // a phone paired since answers job cards only (a program on this PC could have added it). Until step B.
    phones: z.array(z.string().regex(/^[A-Za-z0-9_.:@-]{1,200}$/)).max(50).optional()
  })
  .strict()
/** The phones that may answer one always-ask command (S8): paired when the switch was turned on, and paired still. */
export const commandPhonesOf = (settings: { adminPrompts?: unknown } | null | undefined, pairedNow: readonly string[]): string[] =>
  (adminSettingOf(settings?.adminPrompts)?.phones ?? []).filter((id) => pairedNow.includes(id))
export type AdminPromptsSetting = z.infer<typeof AdminPromptsSetting>

/** This PC and Windows user, as the switch is bound to them. */
export const pcIdOf = (hostname: string, username: string): string => `${String(hostname).trim()}|${String(username).trim()}`.toLowerCase()

/** The saved value, validated; anything else (missing, malformed, extra keys) is null: off. */
export function adminSettingOf(v: unknown): AdminPromptsSetting | null {
  const r = AdminPromptsSetting.safeParse(v)
  return r.success ? r.data : null
}

/** Settings' general save (settings:set): the switch stays exactly as it was; only its own channel changes it. */
export function keepAdminSwitch(before: { adminPrompts?: unknown }, after: { adminPrompts?: unknown }): void {
  if (before.adminPrompts === undefined) delete after.adminPrompts
  else after.adminPrompts = before.adminPrompts
}

/** On only when saved on, valid, and saved on this PC by this Windows user. Off by default. */
export function adminPromptsOn(settings: { adminPrompts?: unknown } | null | undefined, pc: string): boolean {
  const s = adminSettingOf(settings?.adminPrompts)
  return !!s && s.on === true && s.pc === pc
}

// The switch's record (S6): %ProgramData%\Evani.App\switch\on-<user SID>.json, written only by the elevated helper when
// the owner switches it on in Settings (rust-shell/admin/src/win/protect.rs write_marker), in a folder only
// Administrators can change. The setting alone (a file jobs could write) never switches it on; the helper checks the
// record itself at every other start.
export const SWITCH_RECORD_NAME = /^on-S-1-[0-9-]+\.json$/i

/** Whether one of the records' texts says it was switched on for this PC and Windows user. */
export function switchRecordOn(texts: readonly string[], pc: string): boolean {
  return texts.some((t) => {
    try {
      const j = JSON.parse(t)
      return !!j && typeof j === 'object' && j.pc === pc
    } catch {
      return false
    }
  })
}

// ---- Can it work on this PC? (the helper's --probe) ----

export interface AdminProbe {
  // TokenElevationType of Evani.App's own token: limited (an administrator with Windows' prompts: the split
  // token), full (Evani.App itself runs as administrator), default (no split token: a standard user, or prompts off)
  elevation?: 'limited' | 'full' | 'default' | 'unknown'
  adminGroup?: boolean // the account is in Administrators (enabled or deny-only)
  lua?: number | null // EnableLUA (0: Windows' prompts are off altogether)
  adminApprovalType?: number | null // TypeOfAdminApprovalMode (2: Administrator protection)
  consentBehavior?: number | null // ConsentPromptBehaviorAdmin (for the record only)
  signed?: 'signed' | 'unsigned' | 'invalid' // the helper program's own signature
  error?: string
}

export type AdminUnavailable = 'not-windows' | 'no-helper' | 'admin-protection' | 'prompts-off' | 'app-elevated' | 'not-admin' | 'helper-tampered'
export type AdminAvailability = { ok: true } | { ok: false; code: AdminUnavailable; why: string }

const NOT_AVAILABLE: Record<AdminUnavailable, string> = {
  'not-windows': 'Only on Windows.',
  'no-helper': 'The admin helper isn’t part of this copy of Evani.App.',
  'admin-protection': 'Windows’ Administrator protection is on, so Windows asks for your PIN or fingerprint for every admin step, and nothing may skip that.',
  'prompts-off': 'Windows’ admin prompts are switched off on this PC, so there is nothing for this to approve.',
  'app-elevated': 'Evani.App is running as administrator; this works only when it isn’t.',
  'not-admin': 'Your Windows account isn’t an administrator on this PC.',
  'helper-tampered': 'The admin helper program has been changed since it was signed, so it won’t be used.'
}
export const notAvailableWords = (code: AdminUnavailable): string => NOT_AVAILABLE[code]

export function availabilityOf(platform: string, probe: AdminProbe | null): AdminAvailability {
  const no = (code: AdminUnavailable): AdminAvailability => ({ ok: false, code, why: NOT_AVAILABLE[code] })
  if (platform !== 'win32') return no('not-windows')
  if (!probe || probe.error) return no('no-helper')
  if (probe.signed === 'invalid') return no('helper-tampered')
  // Administrator protection first: under it the account looks like a standard user's.
  if (probe.adminApprovalType === 2) return no('admin-protection')
  if (probe.lua === 0) return no('prompts-off')
  if (probe.elevation === 'full') return no('app-elevated')
  if (probe.elevation === 'limited' && probe.adminGroup !== false) return { ok: true }
  return no('not-admin')
}

/** The probe's JSON line (evani-admin --probe), or null. */
export function parseProbe(text: string | null | undefined): AdminProbe | null {
  try {
    const j = JSON.parse(String(text ?? '').trim().split(/\r?\n/).filter(Boolean).pop() ?? '')
    if (!j || typeof j !== 'object') return null
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
    const elevation = ['limited', 'full', 'default'].includes(j.elevation) ? j.elevation : 'unknown'
    return {
      elevation,
      adminGroup: j.adminGroup === true,
      lua: num(j.lua),
      adminApprovalType: num(j.adminApprovalType),
      consentBehavior: num(j.consentBehavior),
      ...(['signed', 'unsigned', 'invalid'].includes(j.signed) ? { signed: j.signed } : {}),
      ...(typeof j.error === 'string' && j.error ? { error: j.error.slice(0, 300) } : {})
    }
  } catch {
    return null
  }
}

// ---- The deny list ----

export type AdminDenyAction = 'refuse' | 'windows-prompt'
export interface AdminDenial {
  action: AdminDenyAction
  rule: string
  why: string
}
interface ScriptFiles {
  extensions: string[]
  safeFolders: string[]
}
interface DenyRule {
  id: string
  action: AdminDenyAction
  why: string
  patterns: RegExp[]
  scriptFiles?: ScriptFiles
}

// What may follow a script file's extension (the end of its name), and what may stand before an unquoted path.
// The same as deny.rs NAME_END and PATH_START.
const NAME_END = new Set([' ', '"', "'", ';', '|', '&', ')', ',', '>', '<', '}', ']'])
const PATH_START = new Set([' ', '"', "'", '(', '=', ';', '|', '&', ',', '>', '<'])

/** Where the path ending just before `dot` starts: after its opening quote when inside quotes, else after the last space or shell character (deny.rs path_start). */
export function pathStartOf(text: string, dot: number): number {
  let dq = false
  let sq = false
  let open = 0
  for (let i = 0; i < dot; i++) {
    const c = text[i]
    if (c === '"' && !sq) {
      dq = !dq
      open = i + 1
    } else if (c === "'" && !dq) {
      sq = !sq
      open = i + 1
    }
  }
  if (dq || sq) return open
  for (let i = dot - 1; i >= 0; i--) if (PATH_START.has(text[i])) return i + 1
  return 0
}

// R4: a script path read the way Windows reads it, before it is compared with the safe folders. Lower-cased text in, a
// path out: "/" read as "\", the \\?\ and \??\ forms of a drive path opened, repeated separators and "." dropped, ".."
// applied, and a name's trailing dots and spaces dropped (Windows drops them too). null when the text can't be read
// that way: a path on another machine or a device (UNC, rooted without a drive), a ".." above the top, a name made of
// only dots. deny.rs canonical_script_path does exactly the same (tests/fixtures/admin-deny-cases.json is read by both).
export function canonicalScriptPath(path: string): string | null {
  const s = path
    .replace(/\//g, '\\')
    .replace(/^\\\\[?.]\\(?=[a-z]:\\)/, '')
    .replace(/^\\\?\?\\(?=[a-z]:\\)/, '')
  if (s.startsWith('\\')) return null
  const out: string[] = []
  for (const seg of s.split('\\')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (!out.length) return null
      out.pop()
      continue
    }
    const name = seg.replace(/[. ]+$/, '')
    if (!name) return null
    out.push(name)
  }
  return out.join('\\')
}

// What can't be read from the text once a path starts in a safe folder: variables, streams, wildcards, 8.3 short names.
const UNREADABLE_REST = /[$%:*?<>|]|~\d/
const DRIVE_PATH = /^[a-z]:\\/

/**
 * Where a path really is on this PC (links, junctions and short names followed), lower-cased and without a \\?\ prefix:
 * null when it can't be asked (no file system here), '' when it can't be told. src/main/adminRealPath.ts; deny.rs real_path.
 */
export type RealPath = (canon: string) => string | null

/** Whether a script path is inside a system folder: by its text read whole, and, given a RealPath, by where it really is. */
export function scriptPathIsSafe(path: string, sf: ScriptFiles, real?: RealPath): boolean {
  const canon = canonicalScriptPath(path)
  if (canon === null) return false
  const byText = sf.safeFolders.some((f) => canon.startsWith(f) && canon.length > f.length && !UNREADABLE_REST.test(canon.slice(f.length)))
  if (!byText) return false
  if (!real || !DRIVE_PATH.test(canon)) return true
  const r = real(canon)
  if (r === null) return true
  if (r === '') return false
  return sf.safeFolders.some((f) => {
    if (r.startsWith(f)) return true
    const rf = DRIVE_PATH.test(f) ? real(f.slice(0, -1)) : null
    return !!rf && r.startsWith(`${rf}\\`)
  })
}

/** The script file a (normalized) command names outside the system's own folders, or null (S5; deny.rs unsafe_script). */
export function unsafeScriptOf(text: string, sf: ScriptFiles, real?: RealPath): string | null {
  for (let dot = text.indexOf('.'); dot >= 0; dot = text.indexOf('.', dot + 1)) {
    const m = /^[a-z0-9]*/i.exec(text.slice(dot + 1))
    const ext = m ? m[0] : ''
    if (!ext || !sf.extensions.includes(ext)) continue
    const next = text[dot + 1 + ext.length]
    if (next !== undefined && !NAME_END.has(next)) continue
    const p = text.slice(pathStartOf(text, dot), dot + 1 + ext.length)
    if (!scriptPathIsSafe(p, sf, real)) return p
  }
  return null
}

/** A command as the list reads it: lower-cased, PowerShell's backtick and cmd's caret escapes removed, spaces collapsed. The helper does the same (deny.rs). */
export function normalizeCommand(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[`^]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const RULES: readonly DenyRule[] = (denyJson as { rules: { id: string; action: string; why: string; patterns: string[]; scriptFiles?: ScriptFiles }[] }).rules.map((r) => ({
  id: r.id,
  action: r.action === 'windows-prompt' ? 'windows-prompt' : 'refuse',
  why: r.why,
  patterns: r.patterns.map((p) => new RegExp(p, 'i')),
  ...(r.scriptFiles ? { scriptFiles: { extensions: r.scriptFiles.extensions.map((e) => e.toLowerCase()), safeFolders: r.scriptFiles.safeFolders.map((f) => f.toLowerCase()) } } : {})
}))
export const ADMIN_DENY_RULE_IDS: readonly string[] = RULES.map((r) => r.id)

const pathForms = (p: string): string[] => {
  const n = normalizeCommand(p).replace(/[\\/]+$/, '')
  if (n.length < 4) return []
  return [...new Set([n.replace(/\//g, '\\'), n.replace(/\\/g, '/')])]
}

// The folder named as a whole: followed by the end, a separator, a quote or a shell character, never by more of a
// longer name (C:\...\Evani.App is not C:\...\Evani.App-dev). The helper reads it the same way (deny.rs names_folder).
const NAME_ENDS = new Set(['\\', '/', ' ', '"', "'", '`', ';', ',', '|', '&', ')', '>', '<', '*'])
export function namesFolder(text: string, form: string): boolean {
  for (let i = text.indexOf(form); i >= 0; i = text.indexOf(form, i + 1)) {
    const next = text[i + form.length]
    if (next === undefined || NAME_ENDS.has(next)) return true
  }
  return false
}

/**
 * What the deny list says about a command: null (it may run), or the first matching rule. A refuse rule wins over a
 * windows-prompt one. `ownFolders`: Evani.App's own install, data and admin-log folders as they are on this PC, which
 * are refused however they are named.
 */
export function adminDenial(command: string, ownFolders: readonly string[] = [], real?: RealPath): AdminDenial | null {
  const text = normalizeCommand(command)
  let prompt: AdminDenial | null = null
  for (const r of RULES) {
    if (!r.patterns.some((re) => re.test(text)) && !(r.scriptFiles && unsafeScriptOf(text, r.scriptFiles, real))) continue
    if (r.action === 'refuse') return { action: 'refuse', rule: r.id, why: r.why }
    prompt ??= { action: 'windows-prompt', rule: r.id, why: r.why }
  }
  for (const f of ownFolders) {
    if (pathForms(f).some((form) => namesFolder(text, form))) return { action: 'refuse', rule: 'evani-own', why: "it touches Evani.App's own programs, data or admin log" }
  }
  return prompt
}

// ---- The admin log ----

// run-start: the helper's line before each command runs (S4), so a command that ends the helper still left one; the
// list shows it only when no end followed. switch-on, switch-off: the switch's record written or removed (S6).
// job-approved, job-declined, job-ended, command-approved, command-declined: a job's one yes (or No), its end and why,
// and the phone's answer for one always-ask command (src/shared/adminJobs.ts), each with who answered.
export type AdminLogKind =
  | 'run'
  | 'run-start'
  | 'refused'
  | 'needs-prompt'
  | 'firewall'
  | 'session-start'
  | 'session-end'
  | 'declined'
  | 'switch-on'
  | 'switch-off'
  | 'job-approved'
  | 'job-declined'
  | 'job-ended'
  | 'command-approved'
  | 'command-declined'
export interface AdminLogEntry {
  at: string // ISO time
  kind: AdminLogKind
  source: 'helper' | 'app' // written by the helper (protected) or by Evani.App (its own refusals)
  notedAt?: string // a note Evani.App made earlier and the helper copied in: when Evani.App made it
  mode?: 'session' | 'once'
  project?: string
  job?: string
  agent?: string
  command?: string
  exit?: number | null
  timedOut?: boolean
  ms?: number
  rule?: string
  why?: string
  jobId?: string // the job's thread, whose yes covered it
  by?: string // who approved: "on your phone (<name>)" or "on this PC (the weaker way)"
  code?: string // the short code both screens showed
}

const KINDS: readonly AdminLogKind[] = [
  'run',
  'run-start',
  'refused',
  'needs-prompt',
  'firewall',
  'session-start',
  'session-end',
  'declined',
  'switch-on',
  'switch-off',
  'job-approved',
  'job-declined',
  'job-ended',
  'command-approved',
  'command-declined'
]
const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v ? v.slice(0, max) : undefined)

/** One log line, or null when it isn't one. */
export function parseLogLine(line: string, source: AdminLogEntry['source']): AdminLogEntry | null {
  let j: any
  try {
    j = JSON.parse(line)
  } catch {
    return null
  }
  if (!j || typeof j !== 'object' || typeof j.at !== 'string' || !KINDS.includes(j.kind)) return null
  const who = j.who && typeof j.who === 'object' ? j.who : {}
  const e: AdminLogEntry = { at: j.at.slice(0, 40), kind: j.kind, source }
  if (j.mode === 'session' || j.mode === 'once') e.mode = j.mode
  const project = str(who.project ?? j.project, 200)
  const job = str(who.job ?? j.job, 300)
  const agent = str(who.agent ?? j.agent, 200)
  const command = str(j.command, 4000)
  if (project) e.project = project
  if (job) e.job = job
  if (agent) e.agent = agent
  if (command) e.command = command
  if (typeof j.exit === 'number' || j.exit === null) e.exit = j.exit
  if (j.timedOut === true) e.timedOut = true
  if (typeof j.ms === 'number') e.ms = j.ms
  const rule = str(j.rule, 80)
  const why = str(j.why, 400)
  if (rule) e.rule = rule
  if (why) e.why = why
  const jobId = str(who.jobId ?? j.jobId, 200)
  const by = str(j.by ?? who.approvedBy, 200)
  const code = str(j.code, 12)
  if (jobId) e.jobId = jobId
  if (by) e.by = by
  if (code) e.code = code
  const notedAt = source === 'helper' && j.reportedBy === 'evani-app' ? str(j.notedAt, 40) : undefined
  if (notedAt) e.notedAt = notedAt
  return e
}

const noteKey = (at: string, e: AdminLogEntry) => `${at}|${e.kind}|${e.rule ?? ''}|${e.command ?? ''}`

/**
 * The newest `max` entries of both logs, newest first. A command's run-start is dropped once its end (run, or the
 * firewall set-up's line) is there, so only a command that never reported an end keeps it; a note of Evani.App's that
 * the helper has since copied into its own log is shown once, from the helper's.
 */
export function mergeLogs(helperText: string, appText: string, max = 200): AdminLogEntry[] {
  const read = (t: string, s: AdminLogEntry['source']) =>
    String(t ?? '')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => parseLogLine(l, s))
      .filter((e): e is AdminLogEntry => !!e)
  const helper: AdminLogEntry[] = []
  const open = new Map<string, AdminLogEntry[]>()
  for (const e of read(helperText, 'helper')) {
    const key = e.command ?? ''
    if (e.kind === 'run-start') (open.get(key) ?? open.set(key, []).get(key)!).push(e)
    else if (e.kind === 'run' || e.kind === 'firewall') open.get(key)?.pop()
    helper.push(e)
  }
  const unended = new Set([...open.values()].flat())
  const copied = new Set(helper.filter((e) => e.notedAt).map((e) => noteKey(e.notedAt!, e)))
  const app = read(appText, 'app').filter((e) => !copied.has(noteKey(e.at, e)))
  return [...helper.filter((e) => e.kind !== 'run-start' || unended.has(e)), ...app].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, max)
}

/** A log entry in a few plain words, for the Settings list. */
export function logEntryWords(e: AdminLogEntry): string {
  switch (e.kind) {
    case 'run':
      return e.timedOut ? 'Ran as administrator (stopped: took too long)' : `Ran as administrator (exit code ${e.exit ?? '?'})`
    case 'run-start':
      return 'Started as administrator; no end was logged'
    case 'switch-on':
      return 'Switched on in Settings (you said yes to Windows)'
    case 'switch-off':
      return 'Switched off in Settings'
    case 'refused':
      return `Refused: ${e.why ?? 'not allowed'}`
    case 'needs-prompt':
      return `Sent to Windows’ own prompt: ${e.why ?? 'a risky command'}`
    case 'declined':
      return 'Windows’ prompt was declined: nothing ran'
    case 'firewall':
      return e.why ?? 'Firewall set-up'
    case 'session-start':
      return 'Admin helper started (you said yes to Windows)'
    case 'session-end':
      return `Admin helper ended${e.why ? `: ${e.why}` : ''}`
    case 'job-approved':
      return `Admin approved for the job ${e.by ?? ''}`.trim()
    case 'job-declined':
      return `No admin for the job (${e.by ?? 'your answer'})`
    case 'job-ended':
      return `The job’s admin approval ended${e.why ? `: ${e.why}` : ''}`
    case 'command-approved':
      return `One risky command approved ${e.by ?? 'on your phone'}`
    case 'command-declined':
      return `One risky command declined ${e.by ?? 'on your phone'}: nothing ran`
  }
}

// ---- What the Settings screen shows ----

export interface AdminFirewallState {
  programs: { path: string; name: string }[] // the programs the set-up would cover now
  done: boolean // the rules are there (as last checked)
}

export interface AdminPromptsView {
  platform: string
  availability: AdminAvailability
  on: boolean // the switch
  helper: 'off' | 'starting' | 'running'
  helperPid?: number
  since?: number // when the helper started (ms)
  lastUse?: number // its last request (ms)
  idleMinutes: number
  firewall: AdminFirewallState
  log: AdminLogEntry[]
  logFolder: string
  signed?: AdminProbe['signed']
  // The jobs' yeses (src/shared/adminJobs.ts): live ones with Revoke, then the recently ended.
  jobs?: { active: import('./adminJobs').AdminJobGrant[]; ended: import('./adminJobs').AdminJobGrant[] }
  phonePaired?: boolean
  // S8: the phones that may answer a risky command (paired when it was switched on) and those paired since, by name.
  phones?: { command: string[]; since: string[] }
}

export const EMPTY_ADMIN_VIEW: AdminPromptsView = {
  platform: 'win32',
  availability: { ok: false, code: 'no-helper', why: NOT_AVAILABLE['no-helper'] },
  on: false,
  helper: 'off',
  idleMinutes: ADMIN_IDLE_MINUTES,
  firewall: { programs: [], done: false },
  log: [],
  logFolder: ''
}

/** The "Admin is on" line, or null while the helper isn't running. */
export function adminOnWords(v: Pick<AdminPromptsView, 'helper' | 'lastUse' | 'since' | 'idleMinutes'> & { jobs?: number }, now: number): string | null {
  if (v.helper === 'starting') return 'Waiting for your yes in Windows’ prompt…'
  if (v.helper !== 'running') return null
  if (v.jobs && v.jobs > 0) return `Admin is on for ${v.jobs === 1 ? 'one approved job' : `${v.jobs} approved jobs`}: their admin steps run without asking you again (risky ones still do). It ends when the last of them ends.`
  const last = v.lastUse ?? v.since ?? now
  const left = Math.max(0, Math.ceil((last + v.idleMinutes * 60_000 - now) / 60_000))
  return `Admin is on, but no job has your yes yet. It ends by itself after ${left} more minute${left === 1 ? '' : 's'} unless a job you approve uses it.`
}
