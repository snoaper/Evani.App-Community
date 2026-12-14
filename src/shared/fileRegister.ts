// The file register (WORK-23 in the Evani Bible; docs/artefact-lifecycle.md, "The file register"): one list per project
// of every file and folder a helper or the orchestrator makes, each with the job that made it, what it is for and how
// long it is kept (its retention class). The owner's words (16 Nov 2026): "this is a one-stop register… it needs to be
// robust". Helpers, the orchestrator, the weekly clean-up reviewer and Disk clean-up all read and write this one list.
//
// This file is the register's rules in one place: the shapes, the classes, the never-delete list (the "roots"), what is
// overdue, the waiting list, the week of the weekly card and the reviewer's model. Pure: no node, no Electron, every
// clock passed in (tests inject it). The store (lock, atomic save, the central index) is src/main/fileRegisterCore.ts.
//
// The life of an entry:
//   open           its job is running (or paused, or held): a root, never deleted, never counted overdue
//   reviewed       it has a class: given by its own job's end-of-job review, the clean-up reviewer, git or the owner
//   missed-review  its job ended (finished, failed, stopped, crashed or went quiet) without giving it a class
//   not-reviewed   it was already there when the register started (the backfill): nobody has reviewed it yet
//   waiting-delete chosen for deletion (delete-now, or its keep ran out): on the 7-day waiting list, `deleteOn` says when
//                  the daily sweep may delete it for good; Keep or Undo takes it off (the owner's words, 16 Nov 2026)
//   not-a-job      it appeared while no job was running: the owner's own file, out of scope, never counted, never deleted

export const REGISTER_VERSION = 1

export type RetentionClass = 'unreviewed' | 'delete-now' | 'expires' | 'keep-for-good'
export const RETENTION_CLASSES: readonly RetentionClass[] = ['unreviewed', 'delete-now', 'expires', 'keep-for-good']

export type EntryStatus = 'open' | 'reviewed' | 'missed-review' | 'not-reviewed' | 'waiting-delete' | 'not-a-job'
export const ENTRY_STATUSES: readonly EntryStatus[] = ['open', 'reviewed', 'missed-review', 'not-reviewed', 'waiting-delete', 'not-a-job']

// How an entry got on the register: a Write/Edit/NotebookEdit step (tool), the listing of new files at a job's start or
// end (scan: what a shell command made), the first look at a project (backfill), or a helper's own file_register_add.
export type EntryVia = 'tool' | 'scan' | 'backfill' | 'mcp'

export type JobEndHow = 'finished' | 'failed' | 'stopped' | 'handed-over' | 'gone' | 'quiet'

export interface RegisterEntry {
  // The initial lifetime is assigned locally. It is never permission to
  // remove a file: the live job, Git and containment checks still decide.
  lifetime?: ArtifactLifetime
  path: string // its key: from the project folder with "/" ("src/x.ts"), or "work:<name>" in this checkout's work folder
  kind: 'file' | 'dir'
  createdAt: number // UTC ms
  job?: string // the job it belongs to now: the one that made it, or the one a hand-over carried it to
  jobs?: string[] // every job it is put down to (a file a shell made while two jobs ran); `job` is the first
  thread?: string // the thread (the first job of its chain)
  worker?: string // the worker type ("opus-high")
  by?: string // who made it, in words (the task's title, "Orchestrator", "Evani.App")
  via: EntryVia
  purpose?: string // what it is for, in a few words
  retention: RetentionClass
  expiresAt?: number // retention "expires": the moment it may go (a preset is always turned into this)
  reviewedAt?: number
  reviewedBy?: string // a job id, "git", "owner", "reviewer:<job>"
  status: EntryStatus
  deleteOn?: number // waiting-delete: from this moment the daily sweep may delete it for good
  chosenAt?: number // when it went on the waiting list
  chosenWhy?: string // why, in plain words
  carriedFrom?: string[] // the jobs it was carried from by a hand-over
  missedBy?: string // missed-review: the job whose end left it without a class
  bytes?: number // its size when it was last measured
  sizedAt?: number
  tracked?: true // git tracks it: kept for good, never needs a review
  ignored?: true // git ignores it (a place for build output and scratch); untracked and not ignored is uncommitted work
  // Its expiry from the moment it is made (the owner, 9 Dec 2026: autonomous clean-up): it goes `ttlDays` after its job
  // finished, unless its job gave it a class with a date. New entries carry TTL_DAYS_DEFAULT; older ones read as that.
  ttlDays?: number
  keepUntil?: number // stamped when its job ends without giving it a class: endedAt + ttlDays (closeJob)
}

// How long a job's file stays after the job finished when the job gave it no class (the owner's confirmed default).
export const TTL_DAYS_DEFAULT = 30
export const REBUILDABLE_DAYS = 2
export type ArtifactLifetime = 'source' | 'result' | 'evidence' | 'scratch' | 'build-cache' | 'review'

// Keep the classification independent of the worker's prose. Files created
// in one handed-out folder share its most protective observed lifetime.
export function artifactLifetime(key: string, createdByJob: boolean): ArtifactLifetime {
  const path = key.replace(/\\/g, '/').toLowerCase()
  if (!createdByJob || path.split('/').some(part => part === '..' || part === '.')) return 'review'
  if (/(?:^|\/)(?:\.git|references?|deliverables?|exports?|saves?|backup|_archive)(?:\/|$)/.test(path)) return 'result'
  if (/(?:^|\/)releases?(?:\/|$)/.test(path) && !/^\.evani\/(?:tmp\/[^/]+|worktrees)\/target(?:-[\w-]+)?\/(?:[\w-]+\/)?release\/[\w.-]+\.(?:exe|dll|wasm|rlib|rmeta|pdb)$/.test(path)) return 'result'
  if (/^\.evani\/shots\//.test(path) || /(?:^|\/)(?:notes?|reports?|handoffs?|proofs?|reviews?)(?:\/|$)/.test(path) ||
      /\.(?:md|diff|patch|blend|glb|gltf|png|jpe?g|webp|wav|mp[34]|mov|zip|7z|sqlite|db)$/.test(path)) return 'evidence'
  if (/\.(?:[cm]?[jt]sx?|rs|py|ps1|sh|cs|cpp|h|html?|css|toml|tsx?|vue|svelte|sql)$/.test(path)) return 'source'
  if (/^\.evani\/worktrees\/target-col\d+(?:-[a-z0-9_]+)*(?:\/|$)/.test(path)) return 'build-cache'
  if (/^\.evani\/tmp\/[^/]+(?:\/|$)/.test(path)) {
    if (/(?:^|\/)(?:target(?:-[\w-]+)?|\.vite|\.cache|__pycache__)(?:\/|$)/.test(path)) return 'build-cache'
    if (/(?:^|\/)(?:test-scratch|scratch|tmp|test-run|temp|cache)(?:[-_][^/]*)?(?:\/|$)/.test(path.slice(11)) ||
        /\.(?:tmp|temp|cache|obj|pyc|pdb|rmeta|rlib)$/.test(path)) return 'scratch'
  }
  return 'review'
}

export function retentionAtCreation(key: string, createdByJob: boolean): { lifetime: ArtifactLifetime; ttlDays: number } {
  const lifetime = artifactLifetime(key, createdByJob)
  return { lifetime, ttlDays: lifetime === 'scratch' || lifetime === 'build-cache' ? REBUILDABLE_DAYS : TTL_DAYS_DEFAULT }
}
// Who gives a class by the rules alone, at the daily sweep (no card, no reviewer): rulesReview below.
export const RULES_REVIEWER = 'evani-rules'

export interface RegisterJob {
  id: string
  thread?: string
  worker?: string
  by?: string
  startedAt: number
  beatAt: number // its heartbeat: the last sign of life (a step, or Evani.App seeing it running)
  endedAt?: number
  how?: JobEndHow
  carriedTo?: string // a hand-over (or a carry-on) passed its entries to this job
  reviewedAt?: number // its own end-of-job review ran (file_register_review with done: true)
  closedAt?: number // the register's end step ran for it (missed-review marked, delete-now put on the waiting list)
  reviewer?: true // the weekly clean-up reviewer: it may sort every overdue entry, in every project
}

// One row per deleted thing, kept so the owner can see what went (path, size, job, reason, time).
export interface RegisterTombstone {
  path: string
  bytes?: number
  job?: string
  reason: string
  at: number
  how: 'deleted' | 'gone' // deleted by the register's delete path, or found gone by itself
}

export interface RegisterFile {
  // Capture can continue after a damaged register was preserved. No
  // cleanup may rely on the replacement until the records are reconciled.
  unresolvedDamage?: true
  version: number
  root: string
  entries: Record<string, RegisterEntry> // by folded key (lower case on Windows)
  jobs: Record<string, RegisterJob>
  tombstones: RegisterTombstone[]
  scanAt?: number // the last listing of new files
  backfillAt?: number // the first look at the project, done once
  sweepAt?: number // the last daily sweep of this project
  deleting?: { path: string; at: number }[] // written before a delete, cleared after it (a delete cut short is retried)
}

// ---- Defaults, all of them settings (src/shared/types.ts Settings: fileRegister*) ----

export const DAY_MS = 86_400_000
export const HOUR_MS = 3_600_000
export const WAIT_DAYS = 7 // the waiting list: a thing chosen for deletion stays this long (the owner, 16 Nov 2026)
// A job with no sign of life for this long counts as ended. Six hours: longer than any one step a helper waits on (a
// build, a test run, the computer queue), short enough that a crashed job's files are flagged the same day.
export const HEARTBEAT_HOURS_DEFAULT = 6
// A warning when the files a project's jobs made pass this size (the project and its side copies reached 224 GB).
export const SIZE_LIMIT_GB_DEFAULT = 20
export const TOMBSTONES_MAX = 2000
export const SWEEP_EVERY_MS = DAY_MS // the daily sweep: at most once a day per project

export interface RegisterSettings {
  heartbeatHours: number
  sizeLimitGb: number
  waitDays: number
}
export const REGISTER_DEFAULTS: RegisterSettings = { heartbeatHours: HEARTBEAT_HOURS_DEFAULT, sizeLimitGb: SIZE_LIMIT_GB_DEFAULT, waitDays: WAIT_DAYS }

const clampNum = (v: unknown, lo: number, hi: number, d: number): number => {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return d
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d
}
// The limits the Settings controls and the store both keep (owner's task, 16 Nov 2026: 1-48 hours, 1-500 GB).
export const HEARTBEAT_HOURS_RANGE = { min: 1, max: 48 } as const
export const SIZE_LIMIT_GB_RANGE = { min: 1, max: 500 } as const

type RegisterSettingsIn = { fileRegister?: { heartbeatHours?: unknown; sizeLimitGb?: unknown } } | null | undefined
export function registerSettingsOf(s: RegisterSettingsIn): RegisterSettings {
  return {
    heartbeatHours: clampNum(s?.fileRegister?.heartbeatHours, HEARTBEAT_HOURS_RANGE.min, HEARTBEAT_HOURS_RANGE.max, HEARTBEAT_HOURS_DEFAULT),
    sizeLimitGb: clampNum(s?.fileRegister?.sizeLimitGb, SIZE_LIMIT_GB_RANGE.min, SIZE_LIMIT_GB_RANGE.max, SIZE_LIMIT_GB_DEFAULT),
    waitDays: WAIT_DAYS // fixed by the owner: 7 days
  }
}

// What Settings keeps for the register: both values whole and in range, an unset one at its default. Written by the
// main process after every change to `fileRegister`, so a wrong value from any window ends up in range.
export function cleanRegisterSettings(s: RegisterSettingsIn): { heartbeatHours: number; sizeLimitGb: number } {
  const r = registerSettingsOf(s)
  return { heartbeatHours: Math.round(r.heartbeatHours), sizeLimitGb: Math.round(r.sizeLimitGb) }
}

// What a person typed in one of the two Settings boxes: a whole number in range is taken; anything else is refused
// with a plain reason (the box then keeps what is saved and shows the reason).
export type RegisterField = 'heartbeatHours' | 'sizeLimitGb'
export function parseRegisterInput(field: RegisterField, text: string): { ok: true; value: number } | { ok: false; why: string } {
  const range = field === 'heartbeatHours' ? HEARTBEAT_HOURS_RANGE : SIZE_LIMIT_GB_RANGE
  const t = String(text ?? '').trim()
  if (!/^\d+$/.test(t)) return { ok: false, why: `Type a whole number from ${range.min} to ${range.max}.` }
  const n = Number(t)
  if (n < range.min || n > range.max) return { ok: false, why: `Choose a number from ${range.min} to ${range.max}.` }
  return { ok: true, value: n }
}

// ---- Classes and their presets ----

export const EXPIRY_PRESETS: Record<string, { days?: number; months?: number }> = {
  '1d': { days: 1 },
  '7d': { days: 7 },
  '30d': { days: 30 },
  '90d': { days: 90 },
  '6m': { months: 6 },
  '12m': { months: 12 }
}

export interface ClassInput {
  class: string
  days?: number
  months?: number
  preset?: string
}

// A class as a helper gives it, made exact: "expires" always ends on an explicit moment (a preset, days or months from
// now). Returns the fields to write, or the plain reason it can't be taken.
export function resolveRetention(c: ClassInput, now: number): { retention: RetentionClass; expiresAt?: number } | { error: string } {
  const cls = String(c.class ?? '').trim().toLowerCase()
  if (cls === 'delete-now' || cls === 'keep-for-good') return { retention: cls }
  if (cls !== 'expires') return { error: `Unknown class "${c.class}": use delete-now, expires (with days, months or a preset) or keep-for-good.` }
  const preset = c.preset ? EXPIRY_PRESETS[String(c.preset)] : undefined
  if (c.preset && !preset) return { error: `Unknown preset "${c.preset}": use one of ${Object.keys(EXPIRY_PRESETS).join(', ')}, or days or months.` }
  const days = Number(preset?.days ?? c.days ?? 0)
  const months = Number(preset?.months ?? c.months ?? 0)
  if (!(days > 0) && !(months > 0)) return { error: 'An "expires" class needs how long: days, months or a preset (1d, 7d, 30d, 90d, 6m, 12m).' }
  if (days > 3650 || months > 120) return { error: 'Keep it for ten years or less; for longer, use keep-for-good.' }
  let at = now
  if (months > 0) {
    const d = new Date(now)
    d.setUTCMonth(d.getUTCMonth() + Math.round(months))
    at = d.getTime()
  }
  if (days > 0) at += Math.round(days * DAY_MS)
  return { retention: 'expires', expiresAt: at }
}

// ---- Keys ----

export const WORK_PREFIX = 'work:'
export const isWorkKey = (key: string): boolean => key.startsWith(WORK_PREFIX)
export const isOutsideKey = (key: string): boolean => !isWorkKey(key) && (/^[A-Za-z]:\//.test(key) || key.startsWith('/'))
export const foldKey = (key: string, windows: boolean): string => (windows ? key.toLowerCase() : key)
// Inside one of Evani.App's own folders in the project: .evani/tmp/<name> and .evani/shots/<name>.
export const isEvaniPlace = (key: string): boolean => /^\.evani\/(tmp|shots)\//i.test(key)
// The place a path belongs to on the register: Evani.App's own folders are handed out whole, so a file inside
// `.evani/tmp/<name>`, `.evani/shots/<name>`, `.evani/shots/progress/<task>` or the work folder's `work:<name>` is that
// folder's entry (the way the project's record of what was made notes them). Anything else is the file itself.
export function placeKey(key: string): { key: string; folder: boolean } {
  const parts = key.split('/')
  const low = parts.map((p) => p.toLowerCase())
  if (low[0] === '.evani' && (low[1] === 'tmp' || low[1] === 'shots')) {
    const depth = low[1] === 'shots' && low[2] === 'progress' ? 4 : 3
    if (parts.length > depth) return { key: parts.slice(0, depth).join('/'), folder: true }
    return { key, folder: false }
  }
  if (isWorkKey(key)) {
    const rest = key.slice(WORK_PREFIX.length).split('/')
    if (rest.length > 1) return { key: WORK_PREFIX + rest[0], folder: true }
  }
  return { key, folder: false }
}

// The register's own files and the project's records: never on the register.
export const isRegisterOwn = (key: string): boolean => /^\.evani\/(registry(\/|$)|files\.jsonl|\.gitignore$|disk-keep\.json)/i.test(key) || key === '.evani' || /^\.git(\/|$)/i.test(key)

// ---- The never-delete list ----
//
// The "roots" (in the manner of Nix's garbage collector: a short list that always wins). An entry reachable from one is
// never deleted, whatever its class says. `jobOpen` says whether a job is still running, paused or held (Evani.App's own
// list of jobs is asked: a job's files are never deleted while it can still need them).
export interface RootAsk {
  jobOpen(job: string): boolean
}

export function rootWhy(e: RegisterEntry, a: RootAsk): string | null {
  if (e.tracked) return 'Saved in git: kept for good'
  if (e.status === 'not-a-job') return 'Not made by a job: yours, so left alone'
  if (e.retention === 'keep-for-good') return 'Kept for good'
  if (isWorkKey(e.path) || isOutsideKey(e.path)) return 'Outside the project folder: Disk clean-up’s own rules decide'
  for (const j of [e.job, ...(e.jobs ?? [])]) if (j && a.jobOpen(j)) return 'Its job is still running, paused or on hold'
  if (e.status === 'open') return 'Its job has not ended yet'
  // Untracked and not ignored by git: work that was never committed. Only git-ignored places and Evani.App's own
  // folders hold throwaway files.
  if (!e.ignored && !isEvaniPlace(e.path)) return 'Not saved in git yet: it may be work in progress'
  return null
}

// ---- What is overdue, what goes on the waiting list, what is due ----

// Overdue: needs a review that nobody gave (its job ended without one, or it was there before the register).
export const isOverdue = (e: RegisterEntry): boolean => !e.tracked && (e.status === 'missed-review' || e.status === 'not-reviewed')
export const isExpired = (e: RegisterEntry, now: number): boolean => e.retention === 'expires' && !!e.expiresAt && e.expiresAt <= now

// Entries that should go on the waiting list now: chosen for deletion (delete-now) or whose keep ran out, and that no
// root holds. Nothing is deleted here.
export function toWaitingList(reg: RegisterFile, now: number, a: RootAsk): RegisterEntry[] {
  const out: RegisterEntry[] = []
  for (const e of Object.values(reg.entries)) {
    if (e.status === 'waiting-delete' || e.status === 'not-a-job' || e.status === 'open') continue
    if (e.retention !== 'delete-now' && !isExpired(e, now)) continue
    if (rootWhy(e, a)) continue
    out.push(e)
  }
  return out
}

// The periodic review by the rules (the owner, 9 Dec 2026: no card, no question): an entry nobody sorted (missed-review,
// or not-reviewed from the backfill) whose job has ended gets the class "expires", `ttlDays` (default TTL_DAYS_DEFAULT)
// after its job ended (or, with no job, after it was put on the register), reviewed by "evani-rules". So nothing stays
// overdue and the weekly card has nothing to ask about. An entry one of whose jobs is open now is left as it is.
// Returns how many it sorted. Nothing is deleted here.
export function rulesReview(reg: RegisterFile, now: number, a: RootAsk): number {
  let n = 0
  for (const e of Object.values(reg.entries)) {
    if (e.tracked || (e.status !== 'missed-review' && e.status !== 'not-reviewed')) continue
    const jobs = [...new Set([e.job, ...(e.jobs ?? [])].filter((j): j is string => !!j))]
    if (jobs.some((j) => a.jobOpen(j) || (reg.jobs[j] && !reg.jobs[j].endedAt))) continue
    const ends = jobs.map((j) => reg.jobs[j]?.endedAt).filter((t): t is number => typeof t === 'number' && t > 0)
    const end = ends.length ? Math.max(...ends) : e.createdAt
    const ttl = typeof e.ttlDays === 'number' && e.ttlDays > 0 ? e.ttlDays : TTL_DAYS_DEFAULT
    e.retention = 'expires'
    e.expiresAt = e.keepUntil ?? end + ttl * DAY_MS
    e.status = 'reviewed'
    e.reviewedAt = now
    e.reviewedBy = RULES_REVIEWER
    delete e.missedBy
    n++
  }
  return n
}

export function chooseForDeletion(e: RegisterEntry, now: number, why: string, waitDays = WAIT_DAYS): void {
  e.status = 'waiting-delete'
  e.chosenAt = now
  e.chosenWhy = why
  e.deleteOn = now + waitDays * DAY_MS
}

// On the waiting list past its 7 days, and still held by no root: what the daily sweep may hand to Disk clean-up's
// delete path (which checks everything again at that moment).
export function dueForDeletion(reg: RegisterFile, now: number, a: RootAsk): RegisterEntry[] {
  return Object.values(reg.entries).filter((e) => e.status === 'waiting-delete' && !!e.deleteOn && e.deleteOn <= now && !rootWhy(e, a))
}

export interface RegisterCounts {
  entries: number
  open: number
  overdue: number
  missed: number
  notReviewed: number
  waiting: number
  due: number
  expired: number
  keep: number
  jobBytes: number // the size of what jobs made, not kept for good and not tracked (for the size warning)
}

export function countsOf(reg: RegisterFile, now: number): RegisterCounts {
  const c: RegisterCounts = { entries: 0, open: 0, overdue: 0, missed: 0, notReviewed: 0, waiting: 0, due: 0, expired: 0, keep: 0, jobBytes: 0 }
  for (const e of Object.values(reg.entries)) {
    c.entries++
    if (e.status === 'open') c.open++
    if (isOverdue(e)) c.overdue++
    if (e.status === 'missed-review' && !e.tracked) c.missed++
    if (e.status === 'not-reviewed' && !e.tracked) c.notReviewed++
    if (e.status === 'waiting-delete') {
      c.waiting++
      if (e.deleteOn && e.deleteOn <= now) c.due++
    }
    if (isExpired(e, now) && e.status !== 'waiting-delete') c.expired++
    if (e.retention === 'keep-for-good' || e.tracked) c.keep++
    else if (e.status !== 'not-a-job' && (e.job || e.jobs?.length)) c.jobBytes += e.bytes ?? 0
  }
  return c
}

export const overSizeLimit = (c: RegisterCounts, s: RegisterSettings): boolean => c.jobBytes > s.sizeLimitGb * 1024 ** 3

// ---- The weekly card ----

// The week a moment is in, by the local Monday it starts on ("2026-11-16"). Local time: "each Monday" is the owner's.
export function weekKey(now: number): string {
  const d = new Date(now)
  const back = (d.getDay() + 6) % 7 // days since Monday
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - back)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${monday.getFullYear()}-${p(monday.getMonth() + 1)}-${p(monday.getDate())}`
}
export const isMonday = (now: number): boolean => new Date(now).getDay() === 1

export interface WeeklyState {
  lastWeek?: string // the week whose card was raised
  lastCardAt?: number
  lastAnswer?: 'launch' | 'skip'
  lastAnswerAt?: number
}

// Is this the moment for the week's card? Exactly one card per week: the first time Evani.App opens (or looks, while it
// stays open) on a Monday, with something overdue. If the app is not opened on the Monday, the first open later that
// week raises it instead (a week is never skipped because the PC was off). Nothing overdue: no card, and it looks again.
export function weeklyDue(st: WeeklyState, now: number, overdue: number): { raise: boolean; week: string } {
  const week = weekKey(now)
  return { raise: overdue > 0 && st.lastWeek !== week, week }
}

// The cheapest model switched on in Settings, as a worker: Haiku, else Sonnet; null when neither is on.
export function cheapestReviewer(workers: readonly string[]): string | null {
  if (workers.includes('haiku-low')) return 'haiku-low'
  if (workers.includes('sonnet-low')) return 'sonnet-low'
  return null
}

export const WEEKLY_LAUNCH = 'Launch clean-up reviewer'
export const WEEKLY_SKIP = 'Skip'

const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-GB')} ${n === 1 ? one : many}`

// The card's words (the owner's card rules: the exact request in the headline, nothing preselected, a send button that
// names the action, plain words and no paths).
export function weeklyCardWords(overdue: number, projects: readonly { name: string; overdue: number }[]): {
  question: string
  reason: string
  impact: string
  options: string[]
  optionDescriptions: string[]
  optionButtons: string[]
} {
  const where = projects.filter((p) => p.overdue > 0).sort((a, b) => b.overdue - a.overdue)
  const top = where.slice(0, 3).map((p) => `${p.name} (${p.overdue.toLocaleString('en-GB')})`).join(', ')
  const more = where.length > 3 ? ` and ${plural(where.length - 3, 'more project')}` : ''
  return {
    question: `Launch the clean-up reviewer for ${plural(overdue, 'file')} nobody has sorted yet?`,
    reason: `Helpers left ${plural(overdue, 'file')} without saying whether they can go, in ${top}${more}. A low-cost helper can sort them: what can go waits 7 days before it is deleted, and you can keep anything in that time.`,
    impact: 'Nothing is sorted or deleted. They wait for next week’s card.',
    options: [WEEKLY_LAUNCH, WEEKLY_SKIP],
    optionDescriptions: [
      'A low-cost helper sorts each file: keep for good, keep for a while, or delete. Nothing is deleted for 7 days, and you can keep any of it.',
      'Nothing happens now. The same files come back on next Monday’s card.'
    ],
    optionButtons: [WEEKLY_LAUNCH, WEEKLY_SKIP]
  }
}

export function sizeWarningWords(project: string, bytes: number, limitGb: number): { question: string; reason: string; impact: string } {
  const gb = (bytes / 1024 ** 3).toFixed(1)
  return {
    question: `Files that helpers made in ${project} now take ${gb} GB`,
    reason: `That is over the ${limitGb} GB warning line in Settings. The weekly clean-up card and Disk clean-up show what can go.`,
    impact: 'Nothing; this is just so you know.'
  }
}
