// Owner-approved admin work, one yes per job (SAFE-33, docs/admin-prompts.md "One yes per job"; the words and records:
// src/shared/adminJobs.ts). The part without Electron:
//
//   - request_admin_for_job: a job (a helper's thread; every worker that carries it on shares it) asks once. Evani.App
//     raises its own card in the app and puts the same request on the paired phones (admin.list / adminApproval:update),
//     with one short code on both. The first answer wins; the other side's copy is taken down at once.
//   - a yes is a grant: live until the job ends, ADMIN_JOB_MAX_HOURS, a revoke (thread, Settings, phone) or Off. It is
//     kept across Restart & update (REPO-16): `save` after every change, `load` at start.
//   - a No is kept too: that job carries on without admin and is never asked again.
//   - one always-ask command (a deny-list "windows-prompt" rule) asks the phone for that command alone, shown whole;
//     only a phone's answer counts, a timeout means no. With no phone paired, Windows' own prompt asks (the caller).
//   - every answer and every end goes to the admin log, with who approved and why it ended.
//
// Plain logic with everything it touches passed in: tests/adminJobs.test.mjs runs it in Node.

import {
  ADMIN_CODE_RE,
  ADMIN_COMMAND_CARD_MS,
  ADMIN_ENDED_KEEP,
  ADMIN_ID_RE,
  ADMIN_JOB_CARD_MS,
  ADMIN_JOB_MAX_MS,
  ADMIN_OPEN_MAX,
  TOOL_WORDS,
  approverWords,
  cleanJobInput,
  commandHashOf,
  endWords,
  grantLive,
  isEndWhy,
  oneLine,
  purposeHashOf,
  shortCodeOf,
  viewOfGrant,
  viewOfRequest,
  type AdminApprover,
  type AdminCommandRequest,
  type AdminEndWhy,
  type AdminJobGrant,
  type AdminJobLogKind,
  type AdminJobMember,
  type AdminJobNo,
  type AdminJobRequest,
  type AdminPhoneList,
  type AdminRequestRecord
} from '../shared/adminJobs'
import { handoverWords, type AdminJobOf } from '../shared/adminJobChain'

export interface AdminJobLogEntry {
  kind: AdminJobLogKind
  at: number
  project: string
  job: string // the job's title
  jobId: string
  agent: string
  by?: string // approverWords
  why?: string
  command?: string
  code?: string
}

export interface AdminJobsSaved {
  v: 1
  grants: AdminJobGrant[]
  noes: AdminJobNo[]
  requests: AdminJobRequest[] // waiting job cards (a one-command card never outlives its call)
}

export type AdminReady = { ok: true } | { ok: false; off: boolean; why: string }

export interface AdminJobsDeps {
  now(): number
  newId(): string
  randomHex(bytes: number): string
  // The switch is on and it can work on this PC.
  ready(): Promise<AdminReady>
  // The job an agent's call belongs to: its first worker and its title, and the workers from it to this one, joined only
  // by Evani.App's own hand-overs of the same task (src/shared/adminJobChain.ts adminJobOfRuns, M1). null: not a
  // helper's run (the orchestrator, an unknown caller).
  jobOf(projectId: string, agentId: string): AdminJobOf | null
  // Whether that job has ended: its latest worker (through Evani.App's own hand-overs) finished and nobody of the job
  // carries it on (adminJobEndedRuns).
  jobEnded(projectId: string, jobId: string): boolean
  projectName(projectId: string): string
  phonePaired(): boolean
  // S8: phones that may answer one always-ask command: those paired before the switch was turned on (a phone added
  // since, for example by a program on this PC, answers job cards only). Left out: every paired phone.
  commandPhonePaired?(): boolean
  phoneMayAnswerCommand?(deviceId: string): boolean
  // S8: the names of phones paired since the switch was turned on (shown on every phone and in Settings).
  newPhones?(): string[]
  // The job's card in Evani.App (job requests only), and taking it down (answered elsewhere, ended).
  raiseCard(r: AdminJobRequest, phone: boolean): void
  settleCard(id: string, why: string): void
  // The phones' list changed.
  broadcast(list: AdminPhoneList): void
  // A line in the project's chat about the job.
  notice(projectId: string, line: string, tone: 'info' | 'error'): void
  // The answer reached no waiting call: it goes to the agent as a message (`owner`: the owner's own decision).
  tell(projectId: string, agentId: string, text: string, owner: AdminApprover | null): void
  log(e: AdminJobLogEntry): void
  load(): AdminJobsSaved | null
  save(s: AdminJobsSaved): void
  // Something changed (Settings, the threads' lines, the session's end when no yes is live).
  changed(): void
  setTimer?(fn: () => void, ms: number): unknown
  clearTimer?(t: unknown): void
}

export type JobGate =
  | { ok: true; grant: AdminJobGrant }
  | { ok: false; code: 'not-a-job' | 'not-asked' | 'not-member' | 'waiting' | 'declined' | 'ended'; why: string }

export type CommandAnswer =
  | { kind: 'approved'; by: AdminApprover; id: string; code: string; at: number } // at: when the phone said yes (S3)
  | { kind: 'declined'; by: AdminApprover }
  | { kind: 'no-phone' }
  | { kind: 'timeout' }
  | { kind: 'cancelled' }
  | { kind: 'ended'; why: AdminEndWhy } // the job's yes ended while it waited (M2): never runs
  | { kind: 'busy' }

export interface ToolAnswer {
  text: string
  isError?: boolean
  id?: string
  owner?: AdminApprover // the owner's own decision (the wiring adds the owner-message header)
  outcome: 'approved' | 'declined' | 'waiting' | 'refused' | 'already'
}

type Outcome = { kind: 'decided'; yes: boolean; by: AdminApprover } | { kind: 'expired' } | { kind: 'cancelled' } | { kind: 'release' }

interface Pending {
  rec: AdminRequestRecord
  waiters: Set<(o: Outcome) => void>
  late: boolean // no call waits for it any more: its answer goes as a message
  timer: unknown
}

export const JOB_GATE_WORDS = {
  notAJob: 'run_as_admin works only for a job’s helper whose job the owner approved; the orchestrator delegates admin work to a helper.',
  notMember: 'The owner’s admin yes for this job covers the worker that asked and the workers Evani.App itself handed the job on to, and this worker is neither. Nothing runs as administrator for it.',
  notAsked: `This job hasn’t asked the owner for admin rights yet. Call request_admin_for_job first (at the job’s start: its purpose and expected steps); only his yes lets run_as_admin run anything.`,
  waiting: 'This job’s admin approval still waits for the owner’s answer: nothing runs as administrator until he says yes. Carry on with the parts that need no admin.',
  declined: 'The owner said No to admin rights for this job: nothing runs as administrator. Carry on without admin; don’t ask again.',
  ended: (why: AdminEndWhy) => `This job’s admin approval has ended (${endWords(why)}), so nothing runs as administrator. Carry on without admin.`
}

// S8: a phone paired since the switch was turned on answers job cards only (a program on this PC could have paired it).
export const PHONE_TOO_NEW =
  'This phone was paired after “Approve Windows admin prompts for jobs” was switched on, so it can’t answer a risky command (one added since could be a program’s). Answer on a phone paired before, or switch the setting off and on again.'
// M2: a risky command whose job's yes ended while its card waited.
export const COMMAND_ENDED = 'That job’s admin yes has ended (revoked, or past its time limit), so this command can’t run.'

// ---- S1: what a restart brings back is checked field by field, and no yes outlives its time limit ----

const RESTORE_SKEW_MS = 60_000
const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined)
const okId = (v: unknown): v is string => typeof v === 'string' && ADMIN_ID_RE.test(v)
const okNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

function cleanApprover(v: unknown): AdminApprover | null {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  if (o?.kind === 'pc') return { kind: 'pc' }
  if (o?.kind === 'phone' && str(o.device, 120) !== undefined && (o.deviceId === '' || okId(o.deviceId))) return { kind: 'phone', device: o.device as string, deviceId: o.deviceId as string }
  return null
}

/** A kept yes as it may come back after a restart, or null. Its end is capped at 8 hours from its yes (S1). */
export function cleanRestoredGrant(v: unknown, now: number): AdminJobGrant | null {
  const g = v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  if (!g || !okId(g.id) || !okId(g.projectId) || !okId(g.jobId) || !okId(g.agentId) || !okNum(g.at) || !okNum(g.until)) return null
  if (g.at > now + RESTORE_SKEW_MS) return null
  const by = cleanApprover(g.by)
  const purpose = str(g.purpose, 400)
  if (!by || purpose === undefined || typeof g.code !== 'string' || !ADMIN_CODE_RE.test(g.code)) return null
  const steps = Array.isArray(g.steps) ? g.steps.filter((x): x is string => typeof x === 'string').slice(0, 8).map((x) => x.slice(0, 200)) : []
  const until = Math.min(g.until, g.at + ADMIN_JOB_MAX_MS)
  const e = g.ended && typeof g.ended === 'object' ? (g.ended as Record<string, unknown>) : null
  // A damaged end still ends it.
  const ended = 'ended' in g && g.ended !== undefined ? (e && okNum(e.at) && isEndWhy(e.why) ? { at: e.at, why: e.why } : { at: now, why: 'expired' as AdminEndWhy }) : undefined
  const members: AdminJobMember[] = (Array.isArray(g.members) ? g.members : [])
    .map((m) => (m && typeof m === 'object' ? (m as Record<string, unknown>) : null))
    .filter((m): m is Record<string, unknown> => !!m && okId(m.agentId) && okNum(m.at) && typeof m.how === 'string' && ['asked', 'switch', 'memory', 'handed-over', 'resume', 'fresh'].includes(m.how))
    .slice(0, 50)
    .map((m) => ({ agentId: m.agentId as string, task: str(m.task, 300) ?? '', how: m.how as AdminJobMember['how'], at: m.at as number }))
  return {
    id: g.id,
    projectId: g.projectId,
    projectName: str(g.projectName, 200) ?? '',
    jobId: g.jobId,
    agentId: g.agentId,
    jobTitle: str(g.jobTitle, 300) ?? 'A job',
    purpose,
    purposeHash: str(g.purposeHash, 128) ?? '',
    steps,
    code: g.code,
    by,
    at: g.at,
    until,
    ...(ended ? { ended } : {}),
    members: members.length ? members : [{ agentId: g.agentId, task: '', how: 'asked', at: g.at }]
  }
}

function cleanRestoredNo(v: unknown, now: number): AdminJobNo | null {
  const n = v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  const by = cleanApprover(n?.by)
  if (!n || !okId(n.jobId) || !okId(n.projectId) || !okNum(n.at) || n.at > now + RESTORE_SKEW_MS || !by) return null
  return { jobId: n.jobId, projectId: n.projectId, at: n.at, by }
}

function cleanRestoredRequest(v: unknown, now: number): AdminJobRequest | null {
  const r = v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  if (!r || r.kind !== 'job' || !okId(r.id) || !okId(r.projectId) || !okId(r.jobId) || !okId(r.agentId) || !okNum(r.createdAt) || !okNum(r.expiresAt)) return null
  const purpose = str(r.purpose, 400)
  if (r.createdAt > now + RESTORE_SKEW_MS || !purpose || typeof r.code !== 'string' || !ADMIN_CODE_RE.test(r.code) || typeof r.nonce !== 'string' || !/^[0-9a-f]{64}$/.test(r.nonce)) return null
  return {
    id: r.id,
    kind: 'job',
    projectId: r.projectId,
    projectName: str(r.projectName, 200) ?? '',
    jobId: r.jobId,
    agentId: r.agentId,
    ...(str(r.agentTask, 300) ? { agentTask: r.agentTask as string } : {}),
    jobTitle: str(r.jobTitle, 300) ?? 'A job',
    purpose,
    steps: Array.isArray(r.steps) ? r.steps.filter((x): x is string => typeof x === 'string').slice(0, 8).map((x) => x.slice(0, 200)) : [],
    code: r.code,
    nonce: r.nonce,
    createdAt: r.createdAt,
    expiresAt: Math.min(r.expiresAt, r.createdAt + ADMIN_JOB_CARD_MS)
  }
}

/**
 * S9: the owner's click on the job card in Evani.App, when the phone's answer already settled it a moment before: the
 * card reads how it really ended ("Answered on your phone (Pixel 8): yes, for this job."), never "You chose …".
 */
export function pcCardOutcome(a: { ok: true } | { ok: false; why: string; settled?: string }): { state: 'resolved'; resolvedWhy: string; answer: undefined } | null {
  return a.ok ? null : { state: 'resolved', resolvedWhy: a.settled ?? a.why, answer: undefined }
}

export function createAdminJobs(d: AdminJobsDeps) {
  const pending = new Map<string, Pending>()
  let grants: AdminJobGrant[] = []
  let noes: AdminJobNo[] = []
  // How each request that ended lately was settled, for an answer that arrives on the other side just after (S9).
  const recent = new Map<string, string>()
  const remember = (id: string, words: string) => {
    recent.set(id, words)
    while (recent.size > 50) recent.delete(recent.keys().next().value!)
  }
  const setTimer = d.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer = d.clearTimer ?? ((t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>))

  // ---- Kept across restarts ----

  const persist = () => {
    const ended = grants.filter((g) => g.ended).slice(-ADMIN_ENDED_KEEP)
    grants = [...grants.filter((g) => !g.ended), ...ended]
    try {
      d.save({ v: 1, grants: grants.map((g) => ({ ...g })), noes: noes.slice(-200), requests: [...pending.values()].map((p) => p.rec).filter((r): r is AdminJobRequest => r.kind === 'job') })
    } catch {
      // Kept in memory; the next change tries again.
    }
  }

  const phoneList = (): AdminPhoneList => {
    const now = d.now()
    let fresh: string[] = []
    try {
      fresh = d.newPhones?.() ?? []
    } catch {
      // The list without it.
    }
    return {
      waiting: [...pending.values()].map((p) => viewOfRequest(p.rec)).sort((a, b) => a.createdAt - b.createdAt),
      active: grants.filter((g) => grantLive(g, now)).map(viewOfGrant),
      ...(fresh.length ? { newPhones: fresh.slice(0, 10) } : {})
    }
  }

  const tellPhones = () => {
    try {
      d.broadcast(phoneList())
    } catch {
      // Phones that missed it ask again (admin.list) when they reconnect.
    }
  }

  const changed = () => {
    persist()
    tellPhones()
    try {
      d.changed()
    } catch {
      // A screen refresh.
    }
  }

  const logOf = (kind: AdminJobLogKind, r: Pick<AdminJobRequest, 'projectName' | 'jobTitle' | 'jobId' | 'agentId'>, extra: Partial<AdminJobLogEntry> = {}) => {
    try {
      d.log({ kind, at: d.now(), project: r.projectName, job: r.jobTitle, jobId: r.jobId, agent: r.agentId, ...extra })
    } catch {
      // The decision stands; only its log line is missing.
    }
  }

  // ---- A request ends: answered, expired, cancelled ----

  function finish(id: string, o: Outcome, quiet = false): boolean {
    const p = pending.get(id)
    if (!p) return false
    pending.delete(id)
    clearTimer(p.timer)
    const waited = p.waiters.size > 0 && !p.late
    for (const w of [...p.waiters]) w(o)
    p.waiters.clear()
    const r = p.rec
    const settled =
      o.kind === 'decided'
        ? `Answered ${approverWords(o.by)}: ${r.kind === 'job' ? (o.yes ? 'yes, for this job' : 'no, it carries on without admin') : o.yes ? 'yes, run this one command' : 'no, don’t run it'}.`
        : o.kind === 'expired'
          ? 'It ran out without an answer.'
          : 'Called off.'
    remember(r.id, settled)
    if (r.kind === 'job') {
      try {
        d.settleCard(r.id, settled)
      } catch {
        // The card's own state is a courtesy.
      }
      if (o.kind === 'decided') {
        const line = o.yes ? TOOL_WORDS.approved(grantOfJob(r.projectId, r.jobId)!, d.now()) : TOOL_WORDS.declined
        if (!waited) d.tell(r.projectId, r.agentId, `Admin approval ${r.id} (“${r.purpose}”): ${line}`, o.by)
      } else if (!waited && o.kind === 'expired') d.tell(r.projectId, r.agentId, `Admin approval ${r.id}: ${TOOL_WORDS.expired}`, null)
    }
    if (!quiet) changed()
    return true
  }

  // ---- The answer (first wins) ----

  /** The owner's answer: on a phone (its name), or on this PC (the job card only). */
  function answer(id: string, yes: boolean, by: AdminApprover): { ok: true } | { ok: false; why: string; settled?: string } {
    const p = pending.get(id)
    if (!p) return { ok: false, why: 'That admin approval is no longer waiting: it was answered elsewhere or ended.', ...(recent.has(id) ? { settled: recent.get(id) } : {}) }
    const r = p.rec
    if (r.kind === 'command' && by.kind !== 'phone') return { ok: false, why: 'Only your phone can answer a risky command: an answer on this PC could be imitated by a program running on it.' }
    if (r.kind === 'command' && by.kind === 'phone' && d.phoneMayAnswerCommand && !d.phoneMayAnswerCommand(by.deviceId)) return { ok: false, why: PHONE_TOO_NEW }
    const now = d.now()
    if (r.kind === 'command') {
      // M2: a Yes counts only while the job's yes it runs under is still live (not revoked, not past its time limit).
      const g = grants.find((x) => x.id === r.grantId)
      if (!g || !grantLive(g, now)) {
        finish(id, { kind: 'cancelled' })
        return { ok: false, why: COMMAND_ENDED, settled: 'Called off: the job’s admin yes had ended.' }
      }
    }
    if (r.kind === 'job') {
      if (d.jobEnded(r.projectId, r.jobId)) {
        finish(id, { kind: 'cancelled' })
        return { ok: false, why: 'That job has ended, so there is nothing to approve.' }
      }
      if (yes) {
        grants.push({
          id: r.id,
          projectId: r.projectId,
          projectName: r.projectName,
          jobId: r.jobId,
          agentId: r.agentId,
          jobTitle: r.jobTitle,
          purpose: r.purpose,
          purposeHash: purposeHashOf(r.purpose, r.steps),
          steps: [...r.steps],
          code: r.code,
          by,
          at: now,
          until: now + ADMIN_JOB_MAX_MS,
          // M1: it covers the worker that asked; workers Evani.App itself hands the job on to join as they first use it.
          members: [{ agentId: r.agentId, task: r.agentTask ?? '', how: 'asked', at: now }]
        })
        logOf('job-approved', r, { by: approverWords(by), why: r.purpose, code: r.code })
        d.notice(r.projectId, `Admin approved for “${r.jobTitle}” ${approverWords(by)}: it ends when the job ends, at most 8 hours. Revoke it in the job’s thread, in Settings or on your phone.`, 'info')
      } else {
        noes.push({ jobId: r.jobId, projectId: r.projectId, at: now, by })
        logOf('job-declined', r, { by: approverWords(by), why: r.purpose, code: r.code })
        d.notice(r.projectId, `No admin for “${r.jobTitle}” (${approverWords(by)}): it carries on without admin.`, 'info')
      }
    } else {
      logOf(yes ? 'command-approved' : 'command-declined', r, { by: approverWords(by), command: r.command, why: r.why, code: r.code })
    }
    finish(id, { kind: 'decided', yes, by })
    return { ok: true }
  }

  // ---- Waiting ----

  function wait(p: Pending, o: { waitMs: number; signal?: AbortSignal }): Promise<Outcome | 'late'> {
    return new Promise((resolve) => {
      let timer: unknown = null
      const done = (v: Outcome | 'late') => {
        clearTimer(timer)
        o.signal?.removeEventListener('abort', onAbort)
        p.waiters.delete(onOutcome)
        resolve(v)
      }
      const onOutcome = (out: Outcome) => {
        if (out.kind === 'release') {
          p.late = true
          return done('late')
        }
        done(out)
      }
      const onAbort = () => {
        p.late = true
        done('late')
      }
      p.waiters.add(onOutcome)
      if (o.signal?.aborted) return onAbort()
      o.signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimer(() => {
        p.late = true
        done('late')
      }, Math.max(1, o.waitMs))
    })
  }

  const grantOfJob = (projectId: string, jobId: string): AdminJobGrant | undefined => {
    for (let i = grants.length - 1; i >= 0; i--) if (grants[i].projectId === projectId && grants[i].jobId === jobId) return grants[i]
    return undefined
  }

  const openFor = (projectId: string, jobId: string, kind: 'job' | 'command'): Pending | undefined =>
    [...pending.values()].find((p) => p.rec.kind === kind && p.rec.projectId === projectId && p.rec.jobId === jobId)

  const newRecordBase = (projectId: string, agentId: string, job: { jobId: string; title: string }, ms: number) => {
    const now = d.now()
    const nonce = d.randomHex(32)
    return { id: d.newId(), projectId, projectName: d.projectName(projectId), jobId: job.jobId, agentId, jobTitle: job.title, code: shortCodeOf(nonce), nonce, createdAt: now, expiresAt: now + ms }
  }

  /** request_admin_for_job. */
  async function requestJob(projectId: string, agentId: string, args: { purpose?: unknown; expected_steps?: unknown }, o: { waitMs: number; signal?: AbortSignal }): Promise<ToolAnswer> {
    sweep()
    const ready = await d.ready()
    if (!ready.ok) return { text: ready.off ? TOOL_WORDS.off : TOOL_WORDS.unavailable(ready.why), isError: true, outcome: 'refused' }
    const job = d.jobOf(projectId, agentId)
    if (!job) return { text: TOOL_WORDS.notAJob, isError: true, outcome: 'refused' }
    const now = d.now()
    const g = grantOfJob(projectId, job.jobId)
    if (g && grantLive(g, now)) return join(g, job, agentId, now) ? { text: TOOL_WORDS.already(g, now), outcome: 'already' } : { text: JOB_GATE_WORDS.notMember, isError: true, outcome: 'refused' }
    if (noes.some((n) => n.projectId === projectId && n.jobId === job.jobId)) return { text: TOOL_WORDS.declinedBefore, isError: true, outcome: 'declined' }
    // A job asks once; only a yes that ran out at its time limit may be asked for again.
    if (g?.ended && g.ended.why !== 'expired') return { text: TOOL_WORDS.ended(g.ended.why), isError: true, outcome: 'refused' }
    const input = cleanJobInput(args.purpose, args.expected_steps)
    if (!input) return { text: TOOL_WORDS.noPurpose, isError: true, outcome: 'refused' }
    let p = openFor(projectId, job.jobId, 'job')
    if (!p) {
      if (pending.size >= ADMIN_OPEN_MAX) return { text: TOOL_WORDS.tooMany, isError: true, outcome: 'refused' }
      const mine = job.chain[job.chain.length - 1]
      const rec: AdminJobRequest = { ...newRecordBase(projectId, agentId, job, ADMIN_JOB_CARD_MS), kind: 'job', purpose: input.purpose, steps: input.steps, ...(mine?.task ? { agentTask: mine.task } : {}) }
      p = { rec, waiters: new Set(), late: false, timer: null }
      const id = rec.id
      p.timer = setTimer(() => finish(id, { kind: 'expired' }), ADMIN_JOB_CARD_MS)
      pending.set(id, p)
      try {
        d.raiseCard(rec, d.phonePaired())
      } catch {
        // The phone still has it.
      }
      changed()
    }
    const out = await wait(p, o)
    if (out === 'late') return { text: TOOL_WORDS.waiting(p.rec.id), id: p.rec.id, outcome: 'waiting' }
    if (out.kind === 'decided') {
      const grant = grantOfJob(projectId, job.jobId)
      return out.yes && grant
        ? { text: TOOL_WORDS.approved(grant, d.now()), id: p.rec.id, owner: out.by, outcome: 'approved' }
        : { text: TOOL_WORDS.declined, id: p.rec.id, owner: out.by, isError: true, outcome: 'declined' }
    }
    return { text: out.kind === 'expired' ? TOOL_WORDS.expired : TOOL_WORDS.cancelled, id: p.rec.id, isError: true, outcome: 'refused' }
  }

  /** run_as_admin's first question: does this job hold a live yes? */
  function gate(projectId: string, agentId: string): JobGate {
    sweep()
    const job = d.jobOf(projectId, agentId)
    if (!job) return { ok: false, code: 'not-a-job', why: JOB_GATE_WORDS.notAJob }
    const now = d.now()
    const g = grantOfJob(projectId, job.jobId)
    if (g && grantLive(g, now)) return join(g, job, agentId, now) ? { ok: true, grant: g } : { ok: false, code: 'not-member', why: JOB_GATE_WORDS.notMember }
    if (noes.some((n) => n.projectId === projectId && n.jobId === job.jobId)) return { ok: false, code: 'declined', why: JOB_GATE_WORDS.declined }
    if (openFor(projectId, job.jobId, 'job')) return { ok: false, code: 'waiting', why: JOB_GATE_WORDS.waiting }
    if (g?.ended) return { ok: false, code: 'ended', why: JOB_GATE_WORDS.ended(g.ended.why) }
    return { ok: false, code: 'not-asked', why: JOB_GATE_WORDS.notAsked }
  }

  /**
   * M1: whether this worker is covered by the job's live yes: the worker that asked, or one Evani.App itself handed the
   * job on to after it (job.chain, from the job's first worker to this one, is joined by Evani.App's own hand-overs only).
   * A worker joining is recorded on the yes, in the admin log and in the chat.
   */
  function join(g: AdminJobGrant, job: AdminJobOf, agentId: string, now: number): boolean {
    const members = (g.members ??= [{ agentId: g.agentId, task: '', how: 'asked', at: g.at }])
    if (members.some((m) => m.agentId === agentId)) return true
    const ids = job.chain.map((s) => s.id)
    const me = ids.lastIndexOf(agentId)
    const from = ids.findIndex((id) => members.some((m) => m.agentId === id))
    const step = job.chain[me]
    if (me < 0 || from < 0 || from >= me || !step?.how) return false
    const m: AdminJobMember = { agentId, task: step.task, how: step.how, at: now }
    members.push(m)
    logOf('job-joined', g, { agent: agentId, by: approverWords(g.by), why: `${handoverWords(step.how)}: ${oneLine(step.task, 200)}`, code: g.code })
    d.notice(g.projectId, `Admin for “${g.jobTitle}” now also covers the worker it was handed on to (${handoverWords(step.how)}): “${oneLine(step.task, 120)}”. Revoke it in the job’s thread, in Settings or on your phone.`, 'info')
    changed()
    return true
  }

  /** One always-ask command: the phone's own yes for it, shown whole with its folder. A timeout or a call that stops waiting is a no. */
  async function askCommand(grant: AdminJobGrant, agentId: string, cmd: { command: string; cwd: string; timeoutMs: number }, rule: string, why: string, o: { waitMs: number; signal?: AbortSignal }): Promise<CommandAnswer> {
    if (!(d.commandPhonePaired ?? d.phonePaired)()) return { kind: 'no-phone' }
    if (pending.size >= ADMIN_OPEN_MAX) return { kind: 'busy' }
    const ms = Math.min(ADMIN_COMMAND_CARD_MS, Math.max(1, o.waitMs))
    const rec: AdminCommandRequest = {
      ...newRecordBase(grant.projectId, agentId, { jobId: grant.jobId, title: grant.jobTitle }, ms),
      kind: 'command',
      grantId: grant.id,
      command: cmd.command,
      cwd: cmd.cwd,
      timeoutMs: cmd.timeoutMs,
      rule,
      why,
      commandHash: commandHashOf(cmd.command, cmd.cwd, cmd.timeoutMs)
    }
    const p: Pending = { rec, waiters: new Set(), late: false, timer: null }
    p.timer = setTimer(() => finish(rec.id, { kind: 'expired' }), ms)
    pending.set(rec.id, p)
    d.notice(grant.projectId, `“${grant.jobTitle}” waits for your phone: one risky admin command (${why}) needs your OK there.`, 'info')
    changed()
    const out = await wait(p, { ...o, waitMs: ms })
    if (out === 'late') {
      // Nobody waits for it any more: it never runs on a late yes.
      finish(rec.id, { kind: 'cancelled' })
      return { kind: 'timeout' }
    }
    if (out.kind === 'decided') {
      if (!out.yes) return { kind: 'declined', by: out.by }
      // M2: the job's yes must still be live, and the same one, when the phone's Yes comes back.
      const live = grantOfJob(grant.projectId, grant.jobId)
      if (!live || live.id !== grant.id || !grantLive(live, d.now())) return { kind: 'ended', why: live?.ended?.why ?? 'expired' }
      return { kind: 'approved', by: out.by, id: rec.id, code: rec.code, at: d.now() }
    }
    return out.kind === 'expired' ? { kind: 'timeout' } : { kind: 'cancelled' }
  }

  // ---- Ends ----

  function endGrant(g: AdminJobGrant, why: AdminEndWhy): void {
    if (g.ended) return
    g.ended = { at: d.now(), why }
    logOf('job-ended', g, { by: approverWords(g.by), why: endWords(why), code: g.code })
    // M2: a risky command of that job still waiting for the phone is called off with it: a Yes there now runs nothing.
    let calledOff = 0
    for (const p of [...pending.values()])
      if (p.rec.kind === 'command' && p.rec.projectId === g.projectId && p.rec.jobId === g.jobId && finish(p.rec.id, { kind: 'cancelled' }, true)) calledOff++
    if (why !== 'job-ended') {
      d.notice(g.projectId, `Admin for “${g.jobTitle}” ended: ${endWords(why)}. Nothing more runs as administrator for it${calledOff ? ', and the risky command waiting for your phone was called off' : ''}; a command it had already started finishes.`, 'info')
      d.tell(g.projectId, g.agentId, TOOL_WORDS.ended(why), null)
    }
  }

  /** Revoke one approval (the job's thread, Settings, a phone's Stop). */
  function revoke(id: string, why: AdminEndWhy): boolean {
    const g = grants.find((x) => x.id === id && !x.ended)
    if (!g || !isEndWhy(why)) return false
    endGrant(g, why)
    changed()
    return true
  }

  /** Off (or a project removed): every approval ends, every waiting card is called off. */
  function revokeAll(why: AdminEndWhy, projectIds?: readonly string[]): number {
    let n = 0
    for (const g of grants) if (!g.ended && (!projectIds || projectIds.includes(g.projectId))) {
      endGrant(g, why)
      n++
    }
    for (const p of [...pending.values()]) if (!projectIds || projectIds.includes(p.rec.projectId)) finish(p.rec.id, { kind: 'cancelled' }, true)
    changed()
    return n
  }

  /** The clock and the jobs: an approval ends with its job or its time limit; a card whose job ended is called off. */
  function sweep(): void {
    const now = d.now()
    let any = false
    for (const g of grants) {
      if (g.ended) continue
      if (now >= g.until) {
        endGrant(g, 'expired')
        any = true
      } else if (d.jobEnded(g.projectId, g.jobId)) {
        endGrant(g, 'job-ended')
        any = true
      }
    }
    for (const p of [...pending.values()]) {
      if (p.rec.expiresAt <= now) any = finish(p.rec.id, { kind: 'expired' }, true) || any
      else if (d.jobEnded(p.rec.projectId, p.rec.jobId)) any = finish(p.rec.id, { kind: 'cancelled' }, true) || any
    }
    if (any) changed()
  }

  /** Restart & update or a pause: waiting calls return now; job cards stay (their answer comes as a message), one-command cards end (nothing ran). */
  function releaseWaits(projectIds?: readonly string[]): number {
    let n = 0
    for (const p of [...pending.values()]) {
      if (projectIds && !projectIds.includes(p.rec.projectId)) continue
      for (const w of [...p.waiters]) {
        w({ kind: 'release' })
        n++
      }
    }
    return n
  }

  /** Start-up: what was kept, checked field by field (S1): no yes outlives 8 hours from its answer. */
  function restore(): void {
    const s = d.load()
    if (!s || s.v !== 1) return
    const now = d.now()
    grants = (Array.isArray(s.grants) ? s.grants : []).map((g) => cleanRestoredGrant(g, now)).filter((g): g is AdminJobGrant => !!g)
    noes = (Array.isArray(s.noes) ? s.noes : []).map((n) => cleanRestoredNo(n, now)).filter((n): n is AdminJobNo => !!n)
    for (const raw of Array.isArray(s.requests) ? s.requests : []) {
      const rec = cleanRestoredRequest(raw, now)
      if (!rec || pending.has(rec.id)) continue
      const p: Pending = { rec, waiters: new Set(), late: true, timer: null }
      p.timer = setTimer(() => finish(rec.id, { kind: 'expired' }), Math.max(1, rec.expiresAt - d.now()))
      pending.set(rec.id, p)
      try {
        d.raiseCard(rec, d.phonePaired())
      } catch {
        // The phone still has it.
      }
    }
    sweep()
    // Each yes still live after the restart: a line in the protected log when the next session's helper starts.
    for (const g of grants) if (grantLive(g, d.now())) logOf('job-restored', g, { by: approverWords(g.by), why: `kept across a restart, ends at the latest ${new Date(g.until).toISOString()}`, code: g.code })
    tellPhones()
  }

  return {
    requestJob,
    answer,
    gate,
    askCommand,
    revoke,
    revokeAll,
    sweep,
    releaseWaits,
    restore,
    phoneList,
    /** Whether a phone that may answer one always-ask command is paired (else Windows' own prompt asks). */
    commandPhoneReady: (): boolean => (d.commandPhonePaired ?? d.phonePaired)(),
    /** A phone was paired or removed: the phones get the list again (S8). */
    phonesChanged: (): void => tellPhones(),
    /** Settings and the threads: live approvals first, then the recently ended. */
    list: (): { active: AdminJobGrant[]; ended: AdminJobGrant[] } => {
      const now = d.now()
      return { active: grants.filter((g) => grantLive(g, now)).map((g) => ({ ...g })), ended: grants.filter((g) => !grantLive(g, now)).map((g) => ({ ...g })).reverse() }
    },
    liveCount: (): number => grants.filter((g) => grantLive(g, d.now())).length,
    waitingRequest: (id: string): AdminRequestRecord | undefined => pending.get(id)?.rec,
    /** The phones answering: only a request in a project the phone can see. */
    projectOf: (id: string): string | undefined => pending.get(id)?.rec.projectId ?? grants.find((g) => g.id === id)?.projectId
  }
}

export type AdminJobs = ReturnType<typeof createAdminJobs>
