// "Approve Windows admin prompts for jobs" (SAFE-33, docs/admin-prompts.md), the part without Electron: what one
// run_as_admin request goes through, in this order, and the session with the admin helper.
//
//   1. the switch: off (the default), nothing is run here and the agent runs its command the usual way, so Windows
//      shows its own admin prompt exactly as before (no change);
//   2. can it work on this PC (availabilityOf: Windows' admin prompts on, Administrator protection off, ...);
//   2b. the job's own yes (adminJobsCore.ts gate; the owner, 18 Nov 2026): a job that never asked with
//      request_admin_for_job, was told No, or whose yes ended runs nothing;
//   3. the command's size;
//   4. the tool guard: the same checks a PowerShell step of that agent gets (Evani.App's private data, stopping
//      Evani.App or shared processes, the keys folder, a browser on the owner's screen, the safety list, including its
//      "ask before deleting outside the project": M2);
//   5. the spend gate: a command that spends money or publishes live is never run as administrator;
//   6. the deny list (adminDenyList.json): refused, or (the always-ask list) asked for that command alone: on the paired
//      phone, shown whole, never covered by the job's yes; with no phone, Windows' own prompt, which shows the command
//      itself in Evani.App's words and comes from a program of its own (M1);
//   7. the helper: the session's (one Windows yes for the session), or a helper of its own for that one command.
// A request any of 1-6 stops never reaches the helper (tests/adminPrompts.test.mjs proves it), and the helper checks
// the deny list again itself before it runs anything (rust-shell/admin/src/deny.rs).
//
// The broker (evani-admin --broker) is a plain child of Evani.App's main process: JSON lines on its stdin and stdout
// (rust-shell/admin/src/proto.rs). It refuses to work for any process but its parent, and only when that parent also
// feeds its stdin. Its start (AdminBroker.start): the broker says ready once it holds both programs locked; Evani.App
// then checks their SHA-256 against the ones it was built with (S1), and only then sends start, with a proof (256
// random bits on the broker's stdin, never a command line) that the elevated helper checks with Evani.App's main
// process itself over AdminVoucher's pipe before it serves anything (S2). AdminSessions keeps at most one session
// helper; it ends on Off, on quit (stdin closes) and when the helper has been unused for its idle time. Refusals and
// No answers made while no helper runs wait in AdminSessions' queue and go into the helper's protected log when the
// next one starts (S4).

import { randomBytes, timingSafeEqual } from 'node:crypto'
import net from 'node:net'
import {
  ADMIN_COMMAND_MAX,
  ADMIN_SESSION_ABOUT,
  ADMIN_TIMEOUT_DEFAULT_MIN,
  ADMIN_TIMEOUT_MAX_MIN,
  ADMIN_TOO_LONG_RULE,
  adminDenial,
  adminTooLongWhy,
  idleMinutesOf,
  riskyAbout,
  riskyAboutFits,
  type AdminAvailability
} from '../shared/adminPrompts'
import { realPathOf } from './adminRealPath'
import type { CommandAnswer, JobGate } from './adminJobsCore'
import { ADMIN_NOT_SHOWN_RULE, adminNotShownWhy, adminShowProblem, approverWords, commandHashOf, endWords, hiddenCharacterOf, type AdminJobGrant } from '../shared/adminJobs'
import { scratchOnlyDeletes } from '../shared/safety'
import { REASONS, classifyCommand } from '../shared/tessCommand'

// ---- One request ----

export interface AdminWho {
  project: string // the project's name
  job?: string // the job (worker) that asked: its task
  agent?: string // its agent id
  jobId?: string // the job's thread (its first worker's id), whose yes covers the command
  approvedBy?: string // who said yes for the job (approverWords)
}

/** The owner's yes for ONE always-ask command, on his phone (the helper runs it in the session and logs it). */
export interface RunApproval {
  kind: 'command'
  id: string // the request's id
  by: string // approverWords
  code: string
  commandHash: string // commandHashOf(the command, its folder, its time limit): the helper checks it is exactly this (M3)
  at: number // when the phone said yes (ms): the helper refuses an old one, and uses each one once (S3)
}

export interface AdminRequest {
  command: string
  cwd?: string
  timeoutMinutes?: number
  // The job's own line about it: for the agent's record only. Never shown in Windows' prompt (M1): that always
  // carries Evani.App's own words (ADMIN_SESSION_ABOUT, riskyAbout).
  reason?: string
  who: AdminWho
  approval?: RunApproval
}

export interface AdminRunResult {
  exit: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  ms: number
  refused?: string // the helper's own deny-list rule
  why?: string
  needsPrompt?: boolean // the helper's list says: Windows' own prompt for this command alone
}

export type AdminHelperAnswer = { ok: true; result: AdminRunResult } | { ok: false; code: string; why: string }

export type AdminOutcome =
  | { kind: 'off' }
  | { kind: 'unavailable'; why: string }
  | { kind: 'no-job'; code: Exclude<JobGate, { ok: true }>['code']; why: string }
  | { kind: 'invalid'; why: string }
  | { kind: 'guard'; why: string }
  | { kind: 'spend'; why: string }
  | { kind: 'refused'; rule: string; why: string }
  | { kind: 'declined'; why: string }
  | { kind: 'command-declined'; by: string }
  | { kind: 'command-unanswered'; why: string }
  | { kind: 'failed'; why: string }
  | { kind: 'ran'; mode: 'session' | 'once' | 'phone'; result: AdminRunResult; by?: string }

export interface AdminFlowDeps {
  on(): boolean
  availability(): Promise<AdminAvailability>
  // The tool guard's refusal (or ask) for this command as the agent's own PowerShell step, or null.
  guard(req: AdminRequest): Promise<string | null>
  // The spend gate: why this command spends money or publishes live, or null.
  spend(req: AdminRequest): string | null
  ownFolders(): readonly string[] // Evani.App's install, data and admin-log folders on this PC
  // 2b: the job's own yes (adminJobsCore.ts gate).
  job(req: AdminRequest): JobGate
  // One always-ask command: the owner's phone, for that command alone (adminJobsCore.ts askCommand). 'no-phone': no
  // phone is paired, so Windows' own prompt asks instead.
  askCommand(grant: AdminJobGrant, req: AdminRequest, rule: string, why: string): Promise<CommandAnswer>
  // Whether a phone would be asked (one that may answer risky commands is paired): its display limits apply then (M3).
  // Left out: they apply.
  phoneRoute?(): boolean
  // `about`: what Windows' prompt shows in its details, always Evani.App's own words (M1).
  run(mode: 'session' | 'once', req: AdminRequest, about: string): Promise<AdminHelperAnswer>
  // A refusal that never reached the helper, for the admin log.
  noteRefusal(req: AdminRequest, rule: string, why: string): void
}

export const SPEND_WHY = 'it spends money or publishes live'

// ---- The tool guard's answer for the command (adminPrompts.ts asks the checks; this reads what they said) ----

/** One check's answer, as gateChainCore.ts readHookAnswer reads it. */
export interface GuardRead {
  deny?: string
  ask?: boolean
  askReason?: string
}
/** The safety list's answer (procOwner.ts safetyListCheck). */
export type SafetyDecision = { action: 'allow' | 'ask' | 'block'; rule: string | null; label: string | null }
export type SafetyAnswer = SafetyDecision | null | 'off' | 'no-answer'
// The safety list's ask about EDITING outside the project: every admin command does that (it is what admin rights are
// for), and the deny list covers the dangerous ones, so that ask alone doesn't stop it. Its ask about DELETING outside
// the project stands, as it does for an ordinary command (M2): the owner's standing "confirm before permanently
// deleting data". Every other ask stops it too.
export const OUTSIDE_RULES: ReadonlySet<string> = new Set(['edit-outside'])
export const DELETE_RULE = 'delete-outside'

export const DELETE_WHY = 'it deletes files or data, and a delete needs the owner’s OK first, which an admin command never asks for. Run it without admin rights, where his card asks first, or tell him what it needs.'

export interface GuardChecks {
  // procOwnerCore.ts denyDecisionStands for this command as a PowerShell step: whether the safety list's ask stands
  // (it drops a "delete outside the project" ask only for an ordinary command in the project, as it does for every
  // agent's own step). Left out: every ask stands.
  stands?: (d: SafetyDecision) => boolean
  // Evani.App's own reading of the command (adminDeletes), used when there is no safety list in this copy ('off'):
  // whether it deletes something that can't be brought back.
  deletes?: () => boolean
}

/**
 * Why the tool guard stops this command, or null. A refusal, or an ask (it needs the owner's OK, which the admin
 * session can't give), stops it; so does a safety list that didn't answer. 'off' (no safety list in this copy, e.g. a
 * test build) leaves the other checks, Evani.App's own delete check and the deny list, in Evani.App and in the helper.
 */
export function guardRefusalOf(reads: readonly GuardRead[], safety: SafetyAnswer, checks: GuardChecks = {}): string | null {
  for (const r of reads) {
    if (r.deny) return r.deny
    if (r.ask) return `it needs the owner’s OK first${r.askReason ? ` (${r.askReason})` : ''}, and an admin command never asks for it.`
  }
  if (safety === 'no-answer') return 'Evani.App’s safety list didn’t answer, so it can’t be checked.'
  if (safety && safety !== 'off') {
    const what = safety.label || safety.rule || 'a step on the safety list'
    if (safety.action === 'block') return `Evani.App’s safety list blocks it: ${what}.`
    if (safety.action === 'ask' && !OUTSIDE_RULES.has(safety.rule ?? '')) {
      const dropped = safety.rule === DELETE_RULE && !!checks.stands && !checks.stands(safety)
      if (!dropped) {
        if (safety.rule === DELETE_RULE) return `Evani.App’s safety list asks the owner first: ${what}. ${DELETE_WHY}`
        return `Evani.App’s safety list asks the owner first: ${what}, and an admin command never asks for it.`
      }
    }
  }
  if (safety === 'off' && checks.deletes?.()) return DELETE_WHY
  return null
}

/** Whether a command deletes something that can't be brought back (Evani.App's own reading, safety.ts's): its delete check for when no safety list runs. */
export function adminDeletes(command: string, projectPath: string): boolean {
  const v = classifyCommand(command, { shell: 'powershell', cwd: projectPath || 'C:\\' })
  const reasons = v.reasons as string[]
  if (reasons.includes(REASONS.discards)) return true
  if (reasons.includes(REASONS.deletes) && !scratchOnlyDeletes(command, projectPath)) return true
  return !!v.refusals?.some((r) => r === 'wipe' || r === 'bigDelete')
}

/** One run_as_admin request, in the fixed order above. */
export async function runAsAdmin(req: AdminRequest, d: AdminFlowDeps): Promise<AdminOutcome> {
  if (!d.on()) return { kind: 'off' }
  const avail = await d.availability()
  if (!avail.ok) return { kind: 'unavailable', why: avail.why }
  // 2b: nothing runs for a job without its own live yes (the owner's card, in Evani.App or on his phone).
  const gate = d.job(req)
  if (!gate.ok) {
    d.noteRefusal(req, `job-${gate.code}`, gate.why)
    return { kind: 'no-job', code: gate.code, why: gate.why }
  }
  const grant = gate.grant
  const command = String(req.command ?? '')
  if (!command.trim()) return { kind: 'invalid', why: 'the command is empty' }
  if (command.length > ADMIN_COMMAND_MAX) return { kind: 'invalid', why: `the command is longer than ${ADMIN_COMMAND_MAX} characters` }
  if (command.includes('\0')) return { kind: 'invalid', why: 'the command has a NUL character' }
  const r: AdminRequest = { ...req, command, who: { ...req.who, jobId: grant.jobId, approvedBy: approverWords(grant.by) } }
  const guard = await d.guard(r)
  if (guard) {
    d.noteRefusal(r, 'guard', guard)
    return { kind: 'guard', why: guard }
  }
  const spend = d.spend(r)
  if (spend) {
    d.noteRefusal(r, 'spend', spend)
    return { kind: 'spend', why: spend }
  }
  const denial = adminDenial(command, d.ownFolders(), realPathOf)
  if (denial?.action === 'refuse') {
    d.noteRefusal(r, denial.rule, denial.why)
    return { kind: 'refused', rule: denial.rule, why: denial.why }
  }
  // R3: Windows' prompt for one risky command shows Evani.App's description and the command, at most so many characters;
  // a command that doesn't fit is never shown in part: it is refused in plain words instead.
  const tooLong = (why: string): AdminOutcome => {
    const w = adminTooLongWhy(why)
    d.noteRefusal(r, ADMIN_TOO_LONG_RULE, w)
    return { kind: 'refused', rule: ADMIN_TOO_LONG_RULE, why: w }
  }
  // One always-ask command: the job's yes never covers it. The phone asks for it alone, shown whole (only a phone's
  // answer counts, a timeout is a no); with no phone paired, Windows' own prompt (M1: its plain description and the
  // command, never the job's own reason; R3: refused when the prompt can't show all of it).
  const notShown = (why: string, problem: string): AdminOutcome => {
    const w = adminNotShownWhy(why, problem)
    d.noteRefusal(r, ADMIN_NOT_SHOWN_RULE, w)
    return { kind: 'refused', rule: ADMIN_NOT_SHOWN_RULE, why: w }
  }
  const askOne = async (rule: string, why: string): Promise<AdminOutcome> => {
    const cwd = r.cwd ?? ''
    // M3: what the owner is shown must be what runs. Invisible or reordering characters are refused on every route;
    // the phone must show the whole command and its folder plainly, or it is refused (as Windows' prompt is, R3).
    const hidden = hiddenCharacterOf(command) ?? hiddenCharacterOf(cwd)
    if (hidden) return notShown(why, `it has ${hidden}, so what you are shown could differ from what runs`)
    const problem = d.phoneRoute?.() === false ? null : adminShowProblem(command, cwd)
    if (problem) return notShown(why, problem)
    const ans = await d.askCommand(grant, r, rule, why)
    if (ans.kind === 'approved') {
      // M2: the job's yes must still be live, and the same one, at the moment it runs.
      const again = d.job(req)
      if (!again.ok || again.grant.id !== grant.id) {
        const w = again.ok ? 'the job’s admin yes was replaced' : again.why
        d.noteRefusal(r, 'command-yes-ended', `the phone’s yes came after the job’s admin yes ended: ${w}`)
        return { kind: 'no-job', code: again.ok ? 'ended' : again.code, why: w }
      }
      const by = approverWords(ans.by)
      const withYes: AdminRequest = { ...r, approval: { kind: 'command', id: ans.id, by, code: ans.code, commandHash: commandHashOf(command, cwd, timeoutMsOf(r.timeoutMinutes)), at: ans.at } }
      const a = await d.run('session', withYes, ADMIN_SESSION_ABOUT)
      if (!a.ok) return a.code === 'declined' ? { kind: 'declined', why: a.why } : { kind: 'failed', why: a.why }
      if (a.result.refused) return { kind: 'refused', rule: a.result.refused, why: a.result.why ?? 'not allowed' }
      return { kind: 'ran', mode: 'phone', result: a.result, by }
    }
    if (ans.kind === 'declined') {
      d.noteRefusal(r, 'command-declined', `the owner answered No ${approverWords(ans.by)} for this one command`)
      return { kind: 'command-declined', by: approverWords(ans.by) }
    }
    if (ans.kind === 'ended') {
      const w = `this job’s admin approval ended while the command waited (${endWords(ans.why)}), so it never runs`
      d.noteRefusal(r, 'command-yes-ended', w)
      return { kind: 'no-job', code: 'ended', why: w }
    }
    if (ans.kind !== 'no-phone') {
      const w = ans.kind === 'busy' ? 'too many admin approvals already wait for the owner' : ans.kind === 'cancelled' ? 'it was called off' : 'the owner didn’t answer on his phone in time'
      d.noteRefusal(r, 'command-unanswered', w)
      return { kind: 'command-unanswered', why: w }
    }
    if (!riskyAboutFits(why, command)) return tooLong(why)
    const a = await d.run('once', r, riskyAbout(why, command))
    if (!a.ok) return a.code === 'declined' ? { kind: 'declined', why: a.why } : { kind: 'failed', why: a.why }
    if (a.result.refused && !a.result.needsPrompt) return { kind: 'refused', rule: a.result.refused, why: a.result.why ?? 'not allowed' }
    return { kind: 'ran', mode: 'once', result: a.result }
  }
  if (denial?.action === 'windows-prompt') return askOne(denial.rule, denial.why)
  const a = await d.run('session', r, ADMIN_SESSION_ABOUT)
  // The helper's own list (it knows the install folder too) can still say a session command is on the always-ask list.
  if (a.ok && a.result.needsPrompt) return askOne(a.result.refused || 'risky', a.result.why || 'it is on the list of risky commands')
  if (!a.ok) return a.code === 'declined' ? { kind: 'declined', why: a.why } : { kind: 'failed', why: a.why }
  if (a.result.refused) return { kind: 'refused', rule: a.result.refused, why: a.result.why ?? 'not allowed' }
  return { kind: 'ran', mode: 'session', result: a.result }
}

export const timeoutMsOf = (minutes: unknown): number => {
  const m = typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 ? minutes : ADMIN_TIMEOUT_DEFAULT_MIN
  return Math.round(Math.min(ADMIN_TIMEOUT_MAX_MIN, Math.max(1 / 60, m)) * 60_000)
}

const tail = (s: string, max: number) => (s.length > max ? `…${s.slice(-max)}` : s)

/** What the agent is told. */
export function adminOutcomeText(o: AdminOutcome): string {
  const usual =
    'Run it the usual way instead (for example Start-Process -Verb RunAs, or the installer itself): Windows then shows the owner its own admin prompt, as it always has.'
  switch (o.kind) {
    case 'off':
      return `“Approve Windows admin prompts for jobs” is off in Settings on this PC, so nothing was run here. ${usual} It is the owner’s switch: don’t switch it on or ask him to.`
    case 'unavailable':
      return `“Approve Windows admin prompts for jobs” can’t work on this PC (${o.why}), so nothing was run here. ${usual}`
    case 'no-job':
      return `Nothing was run as administrator: ${o.why}`
    case 'command-declined':
      return `The owner answered No ${o.by} for this one risky command, so nothing ran. Don’t ask again for it, and don’t try another way round it; carry on without it, or tell him what it needed.`
    case 'command-unanswered':
      return `Nothing ran: this command is on the always-ask list and needs the owner’s own yes on his phone for it alone, and ${o.why}. Don’t try another way round it; tell him what it needs, or try again later.`
    case 'invalid':
      return `Nothing was run: ${o.why}.`
    case 'guard':
      return `Evani.App’s checks stopped this command, so it was not run as administrator: ${o.why} Don’t try another way round it.`
    case 'spend':
      return `This command ${SPEND_WHY}, so it is never run as administrator. Run it without admin rights, where the owner’s own card asks first, or tell the owner what it needs.`
    case 'refused':
      if (o.rule === ADMIN_TOO_LONG_RULE) return `Nothing was run: Windows’ prompt can’t show the whole command, so the owner could not see all of it before saying yes (${o.why}). Split it into shorter commands, each of which the owner then sees whole, or tell him what it needs.`
      return `Never run as administrator by Evani.App: ${o.why}. Nothing was run. Don’t try another way round it (an elevated PowerShell, a script file, a scheduled task); if the owner needs this, tell him what and why so he can do it himself.`
    case 'declined':
      return 'The owner answered No in Windows’ admin prompt, so nothing ran. Don’t ask again for this command; carry on without it, or tell the owner what it needed.'
    case 'failed':
      return `The admin helper couldn’t run it (${o.why}), so nothing ran as administrator. ${usual}`
    case 'ran': {
      const r = o.result
      const head = r.timedOut
        ? `Ran as administrator but was stopped: it took longer than its time limit (${Math.round(r.ms / 1000)} s).`
        : `Ran as administrator: exit code ${r.exit ?? '?'} (${Math.round(r.ms / 1000)} s).`
      const prompt =
        o.mode === 'once'
          ? ' Windows asked the owner for this command alone (it is on the list of risky ones).'
          : o.mode === 'phone'
            ? ` The owner said yes ${o.by ?? 'on his phone'} for this command alone (it is on the list of risky ones).`
            : ''
      const parts = [head + prompt]
      if (r.why) parts.push(r.why)
      if (r.stdout.trim()) parts.push(`Output:\n${tail(r.stdout.trimEnd(), 12_000)}`)
      if (r.stderr.trim()) parts.push(`Errors:\n${tail(r.stderr.trimEnd(), 6_000)}`)
      return parts.join('\n')
    }
  }
}

// ---- Notes for the admin log: refusals that never reached a helper, and No answers in Windows' prompt (S4) ----

// 'refused' and 'declined' (a No in Windows' prompt), and a job's yes, No and end, and the phone's answer for one
// always-ask command (adminJobsCore.ts), each with who answered (`by`) and the code both screens showed.
export type AdminNoteKind = 'refused' | 'declined' | 'job-approved' | 'job-declined' | 'job-ended' | 'job-joined' | 'job-restored' | 'command-approved' | 'command-declined' | 'notes-dropped'
export interface AdminNote {
  at: string // when Evani.App noted it (ISO, whole seconds)
  kind: AdminNoteKind
  command: string
  rule: string
  why: string
  who: AdminWho
  by?: string
  code?: string
  count?: number // S2: the same refusal again and again while no helper ran, folded into one note
}

const isoSeconds = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, 'Z')

export function noteOf(req: Pick<AdminRequest, 'command' | 'who'> | null, rule: string, why: string, kind: AdminNoteKind = 'refused', at = new Date(), extra: { by?: string; code?: string } = {}): AdminNote {
  return {
    at: isoSeconds(at),
    kind,
    command: String(req?.command ?? '').slice(0, 4000),
    rule: rule.slice(0, 80),
    why: why.slice(0, 400),
    who: req?.who ?? { project: '' },
    ...(extra.by ? { by: extra.by.slice(0, 200) } : {}),
    ...(extra.code ? { code: extra.code.slice(0, 12) } : {})
  }
}

// ---- S2: the notes waiting for the next helper ----
// The owner's decisions (a job's yes, No, end, a worker joining, a kept yes; one command's answer; a No in Windows'
// prompt) are never dropped; refusals are, oldest first, past NOTE_QUEUE_MAX, and the same refusal again is folded into
// one note with a count. Anything dropped leaves one "notes-dropped" note saying how many. The queue is kept across a
// restart (AdminSessionDeps loadQueue/saveQueue).
export const NOTE_QUEUE_MAX = 200
export const NOTE_KEEP_MAX = 5000 // a last bound on the owner's decisions alone, so memory stays bounded
const droppable = (n: AdminNote) => n.kind === 'refused'
const sameRefusal = (a: AdminNote, b: AdminNote) => a.kind === 'refused' && b.kind === 'refused' && a.rule === b.rule && a.command === b.command && a.why === b.why && a.who.agent === b.who.agent && a.who.jobId === b.who.jobId

export function queueNote(queue: AdminNote[], n: AdminNote, at = new Date()): AdminNote[] {
  const out = [...queue]
  if (droppable(n)) {
    for (let i = out.length - 1; i >= 0; i--) {
      if (!sameRefusal(out[i], n)) continue
      out[i] = { ...out[i], count: (out[i].count ?? 1) + (n.count ?? 1) }
      return out
    }
  }
  out.push(n)
  let dropped = 0
  while (out.filter(droppable).length > NOTE_QUEUE_MAX) {
    const i = out.findIndex(droppable)
    dropped += out[i].count ?? 1
    out.splice(i, 1)
  }
  while (out.length > NOTE_KEEP_MAX + NOTE_QUEUE_MAX) {
    const i = out.findIndex((x) => x.kind !== 'notes-dropped')
    dropped += out[i].count ?? 1
    out.splice(i, 1)
  }
  if (dropped) {
    const i = out.findIndex((x) => x.kind === 'notes-dropped')
    const total = dropped + (i >= 0 ? (out[i].count ?? 0) : 0)
    const line = noteOf(null, 'queue-full', `${total} older refusal note(s) were dropped while no admin helper ran`, 'notes-dropped', at)
    const note = { ...line, count: total }
    if (i >= 0) out[i] = note
    else out.unshift(note)
  }
  return out
}

/** The kept queue as it comes back after a restart: only well-formed notes. */
export function cleanQueuedNotes(v: unknown): AdminNote[] {
  const kinds: readonly string[] = ['refused', 'declined', 'job-approved', 'job-declined', 'job-ended', 'job-joined', 'job-restored', 'command-approved', 'command-declined', 'notes-dropped']
  const out: AdminNote[] = []
  for (const raw of Array.isArray(v) ? v.slice(0, NOTE_KEEP_MAX + NOTE_QUEUE_MAX) : []) {
    const n = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
    if (!n || typeof n.at !== 'string' || !kinds.includes(n.kind as string) || typeof n.rule !== 'string' || typeof n.why !== 'string') continue
    const who = n.who && typeof n.who === 'object' ? (n.who as Record<string, unknown>) : {}
    out.push({
      at: n.at.slice(0, 40),
      kind: n.kind as AdminNoteKind,
      command: typeof n.command === 'string' ? n.command.slice(0, 4000) : '',
      rule: n.rule.slice(0, 80),
      why: n.why.slice(0, 400),
      who: { project: typeof who.project === 'string' ? who.project.slice(0, 200) : '', ...(['job', 'agent', 'jobId', 'approvedBy'] as const).reduce((a, k) => (typeof who[k] === 'string' ? { ...a, [k]: (who[k] as string).slice(0, 300) } : a), {}) },
      ...(typeof n.by === 'string' ? { by: n.by.slice(0, 200) } : {}),
      ...(typeof n.code === 'string' ? { code: n.code.slice(0, 12) } : {}),
      ...(typeof n.count === 'number' && Number.isFinite(n.count) && n.count > 1 ? { count: Math.floor(n.count) } : {})
    })
  }
  return out
}

/** A note as a line of Evani.App's own log (its data folder, where jobs could write: the helper's log is the one they can't). */
export const noteLine = (n: AdminNote): string =>
  `${JSON.stringify({ at: n.at, kind: n.kind, command: n.command, rule: n.rule, why: n.why, who: n.who, ...(n.by ? { by: n.by } : {}), ...(n.code ? { code: n.code } : {}), ...(n.count ? { count: n.count } : {}) })}\n`

export function appLogLine(req: Pick<AdminRequest, 'command' | 'who'>, rule: string, why: string, at = new Date(), kind: AdminNoteKind = 'refused'): string {
  return noteLine(noteOf(req, rule, why, kind, at))
}

export const DECLINED_SESSION_WHY = 'Windows’ admin prompt for the session was answered No'
export const DECLINED_ONCE_WHY = 'Windows’ admin prompt for this one risky command was answered No'
export const DECLINED_SWITCH_WHY = 'Windows’ admin prompt was answered No when the switch was turned on, so it stayed off'

// ---- The broker (evani-admin --broker), over its stdin and stdout ----

export interface BrokerProcess {
  pid: number | undefined
  write(line: string): boolean
  end(): void
  kill(): void
  alive(): boolean
  onLine(fn: (line: string) => void): void
  onExit(fn: (code: number | null) => void): void
}

/** What wrapBroker needs of a child process (node:child_process's ChildProcess). */
export interface ChildLike {
  pid?: number
  stdin: { writable: boolean; write(s: string): boolean; end(): void; on(e: 'error', fn: () => void): unknown } | null
  stdout: { on(e: 'data', fn: (d: Buffer | string) => void): unknown } | null
  stderr: { on(e: 'data', fn: (d: Buffer | string) => void): unknown } | null
  kill(): boolean
  once(e: 'exit', fn: (code: number | null) => void): unknown
  once(e: 'error', fn: (err: Error) => void): unknown
}

/** The broker child as AdminBroker uses it: lines in, lines out, its end. */
export function wrapBroker(child: ChildLike): BrokerProcess {
  let alive = true
  const exits: ((code: number | null) => void)[] = []
  const lines: ((l: string) => void)[] = []
  child.stdout?.on('data', lineSplitter((l) => lines.forEach((fn) => fn(l))))
  child.stderr?.on('data', () => {})
  child.stdin?.on('error', () => {})
  const done = (code: number | null) => {
    if (!alive) return
    alive = false
    exits.forEach((fn) => fn(code))
  }
  child.once('exit', (code) => done(code))
  child.once('error', () => done(null))
  return {
    pid: child.pid,
    write: (line) => (alive && !!child.stdin?.writable ? child.stdin.write(line) : false),
    end: () => child.stdin?.end(),
    // Our own child, by its PID.
    kill: () => {
      if (alive) child.kill()
    },
    alive: () => alive,
    onLine: (fn) => lines.push(fn),
    onExit: (fn) => exits.push(fn)
  }
}

export type BrokerEvent =
  | { ev: 'ready'; pid: number }
  | { ev: 'started'; helperPid: number; signed: string }
  | { ev: 'failed'; code: string; why: string }
  | ({ ev: 'result'; id: string } & Partial<AdminRunResult>)
  | { ev: 'ended'; why: string }

/** A line from the broker, or null when it isn't one of its events. */
export function parseBrokerLine(line: string): BrokerEvent | null {
  let j: any
  try {
    j = JSON.parse(line)
  } catch {
    return null
  }
  if (!j || typeof j !== 'object' || typeof j.ev !== 'string') return null
  const s = (v: unknown, max = 2000) => (typeof v === 'string' ? v.slice(0, max) : '')
  switch (j.ev) {
    case 'ready':
      return Number.isInteger(j.pid) ? { ev: 'ready', pid: j.pid } : null
    case 'started':
      return Number.isInteger(j.helperPid) ? { ev: 'started', helperPid: j.helperPid, signed: s(j.signed, 20) } : null
    case 'failed':
      return { ev: 'failed', code: s(j.code, 40) || 'failed', why: s(j.why, 400) || 'it failed' }
    case 'ended':
      return { ev: 'ended', why: s(j.why, 200) }
    case 'result':
      if (typeof j.id !== 'string') return null
      return {
        ev: 'result',
        id: j.id,
        exit: typeof j.exit === 'number' ? j.exit : null,
        stdout: s(j.stdout, 512 * 1024),
        stderr: s(j.stderr, 512 * 1024),
        timedOut: j.timedOut === true,
        ms: typeof j.ms === 'number' ? j.ms : 0,
        ...(s(j.refused, 80) ? { refused: s(j.refused, 80) } : {}),
        ...(s(j.why, 400) ? { why: s(j.why, 400) } : {}),
        ...(j.needsPrompt === true ? { needsPrompt: true } : {})
      }
    default:
      return null
  }
}

/** Splits a stream of chunks into lines (CRLF or LF), keeping a partial line until its end comes. */
export function lineSplitter(onLine: (line: string) => void, max = 4 * 1024 * 1024): (chunk: string | Buffer) => void {
  let buf = ''
  return (chunk) => {
    buf += String(chunk)
    let i: number
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '')
      buf = buf.slice(i + 1)
      if (line.trim()) onLine(line)
    }
    if (buf.length > max) buf = '' // a line that never ends is dropped
  }
}

export interface AdminProgram {
  path: string
  name: string
}

export type StartAnswer = { ok: true; helperPid: number; signed: string } | { ok: false; code: string; why: string }

export interface BrokerTimes {
  startMs: number // how long the owner may take to answer Windows' prompt
  marginMs: number // added to a command's own limit
  stopMs: number // after stop, how long until the broker is ended by its PID
}
export const BROKER_TIMES: BrokerTimes = { startMs: 5 * 60_000, marginMs: 30_000, stopMs: 3_000 }

/** The helper's two programs' SHA-256s, as this version of Evani.App was built with them (S1). */
export interface AdminExpect {
  admin: string
  risky: string
}
const HEX64 = /^[0-9a-f]{64}$/

/** admin-helper.json (package.mjs writes it beside the app's files), validated; anything else is null. */
export function adminExpectOf(v: unknown): AdminExpect | null {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  const admin = typeof o?.admin === 'string' ? o.admin.toLowerCase() : ''
  const risky = typeof o?.risky === 'string' ? o.risky.toLowerCase() : ''
  return HEX64.test(admin) && HEX64.test(risky) ? { admin, risky } : null
}

/** Why a start was asked for: the owner's switch in Settings (the helper writes the switch's record), a job, or the set-up (the record must be there: S6). */
export type AdminStartReason = 'switch' | 'job' | 'setup'

/** One broker as it was started: from the protected copy, or from the install folder (then this start copies it there: S1). */
export interface BrokerLaunch {
  proc: BrokerProcess
  install: boolean
  // After the broker said ready (it holds both programs from then on, so they can't change): their SHA-256s against
  // Evani.App's own. null when they match, else why not.
  verify(): Promise<string | null>
}

/** What every start carries. */
export interface BrokerSetup {
  voucher: VouchDesk
  expect: AdminExpect
  pc: string // this PC and Windows user, as the switch is bound to them (pcIdOf)
}

/** One broker and the helper it started: a session's, or a once-only one. */
export class AdminBroker {
  private pending = new Map<string, { resolve: (a: AdminHelperAnswer) => void; timer: ReturnType<typeof setTimeout> }>()
  private next = 0
  private ended: string | null = null
  private startWait: ((a: StartAnswer) => void) | null = null
  private readyWait: (() => void) | null = null
  private isReady = false
  private endedFns: ((why: string) => void)[] = []
  helperPid = 0
  signed = ''
  private proc: BrokerProcess
  private launch: BrokerLaunch
  private setup: BrokerSetup
  private times: BrokerTimes

  constructor(launch: BrokerLaunch, setup: BrokerSetup, times: BrokerTimes = BROKER_TIMES) {
    this.launch = launch
    this.proc = launch.proc
    this.setup = setup
    this.times = times
    this.proc.onLine((l) => this.onLine(l))
    this.proc.onExit((code) => this.finish(code === 0 ? 'the admin helper ended' : `the admin helper ended (exit ${code ?? '?'})`))
  }

  get pid(): number | undefined {
    return this.proc.pid
  }
  get running(): boolean {
    return this.ended === null && this.helperPid > 0
  }
  onEnded(fn: (why: string) => void): void {
    if (this.ended !== null) fn(this.ended)
    else this.endedFns.push(fn)
  }

  private onLine(line: string): void {
    const ev = parseBrokerLine(line)
    if (!ev) return
    if (ev.ev === 'ready') {
      this.isReady = true
      this.readyWait?.()
    } else if (ev.ev === 'started') {
      this.helperPid = ev.helperPid
      this.signed = ev.signed
      this.startWait?.({ ok: true, helperPid: ev.helperPid, signed: ev.signed })
      this.startWait = null
    } else if (ev.ev === 'failed') {
      this.startWait?.({ ok: false, code: ev.code, why: ev.why })
      this.startWait = null
      this.finish(ev.why)
    } else if (ev.ev === 'result') {
      const p = this.pending.get(ev.id)
      if (!p) return
      clearTimeout(p.timer)
      this.pending.delete(ev.id)
      const { ev: _e, id: _i, ...rest } = ev
      p.resolve({ ok: true, result: { exit: null, stdout: '', stderr: '', timedOut: false, ms: 0, ...rest } })
    } else if (ev.ev === 'ended') {
      this.finish(ev.why || 'the admin helper ended')
    }
  }

  private finish(why: string): void {
    if (this.ended !== null) return
    this.ended = why
    this.startWait?.({ ok: false, code: 'ended', why })
    this.startWait = null
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.resolve({ ok: false, code: 'ended', why })
    }
    this.pending.clear()
    for (const fn of this.endedFns.splice(0)) fn(why)
  }

  /**
   * Asks Windows for the one yes and waits for the helper: once the broker is ready, both programs are checked against
   * Evani.App's fingerprints (S1), Evani.App's proof for this broker is registered with its voucher (S2), and the start
   * goes out. `about` is what Windows' prompt shows: Evani.App's own words (M1).
   */
  start(mode: 'session' | 'once', about: string, idleMinutes: number, reason: AdminStartReason): Promise<StartAnswer> {
    if (this.ended !== null) return Promise.resolve({ ok: false, code: 'ended', why: this.ended })
    return new Promise<StartAnswer>((resolve) => {
      let settled = false
      const settle = (a: StartAnswer) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.startWait = null
        resolve(a)
      }
      const refuse = (code: string, why: string) => {
        settle({ ok: false, code, why })
        this.stop()
      }
      const timer = setTimeout(() => refuse('timeout', 'Windows’ admin prompt wasn’t answered in time'), this.times.startMs)
      this.startWait = settle
      const go = async () => {
        let bad: string | null
        try {
          bad = await this.launch.verify()
        } catch (e) {
          bad = `its programs couldn’t be checked (${(e as Error).message})`
        }
        if (settled) return
        if (bad) return refuse('tampered', bad)
        const pid = this.proc.pid
        let vouch = ''
        try {
          vouch = await this.setup.voucher.ready()
        } catch {
          vouch = ''
        }
        if (settled) return
        if (!pid || !vouch) return refuse('vouch', 'Evani.App couldn’t open its pipe to vouch for the admin helper')
        const proof = randomBytes(32).toString('hex')
        this.setup.voucher.allow(pid, proof)
        this.onEnded(() => this.setup.voucher.forget(pid))
        const start = {
          op: 'start',
          mode,
          about: about.slice(0, 600),
          idleMinutes: idleMinutesOf(idleMinutes),
          proof,
          vouch,
          expect: this.setup.expect,
          install: this.launch.install,
          reason,
          pc: this.setup.pc
        }
        if (!this.proc.write(`${JSON.stringify(start)}\n`)) refuse('ended', 'the admin helper went away')
      }
      if (this.isReady) void go()
      else
        this.readyWait = () => {
          this.readyWait = null
          void go()
        }
    })
  }

  private ask(op: Record<string, unknown>, timeoutMs: number): Promise<AdminHelperAnswer> {
    if (this.ended !== null) return Promise.resolve({ ok: false, code: 'ended', why: this.ended })
    const id = `a${++this.next}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        resolve({ ok: false, code: 'timeout', why: 'the admin helper didn’t answer in time' })
      }, timeoutMs + this.times.marginMs)
      this.pending.set(id, { resolve, timer })
      if (!this.proc.write(`${JSON.stringify({ ...op, id })}\n`)) {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve({ ok: false, code: 'ended', why: 'the admin helper went away' })
      }
    })
  }

  run(req: AdminRequest): Promise<AdminHelperAnswer> {
    const timeoutMs = timeoutMsOf(req.timeoutMinutes)
    return this.ask({ op: 'run', command: req.command, cwd: req.cwd ?? '', timeoutMs, who: whoOf(req.who), ...(req.approval ? { approval: req.approval } : {}) }, timeoutMs)
  }

  firewall(programs: readonly AdminProgram[]): Promise<AdminHelperAnswer> {
    return this.ask({ op: 'firewall', programs }, 120_000)
  }

  firewallRemove(): Promise<AdminHelperAnswer> {
    return this.ask({ op: 'firewall-remove' }, 120_000)
  }

  /** A note for the helper's protected log. */
  note(n: AdminNote): boolean {
    if (this.ended !== null) return false
    return this.proc.write(
      `${JSON.stringify({ op: 'note-refusal', id: `n${++this.next}`, command: n.command, rule: n.rule, why: n.why, who: whoOf(n.who), at: n.at, kind: n.kind, by: n.by ?? '', code: n.code ?? '' })}\n`
    )
  }

  /** The owner switched it off: the helper removes the switch's record (S6). */
  switchOff(): boolean {
    if (this.ended !== null) return false
    return this.proc.write(`${JSON.stringify({ op: 'switch-off' })}\n`)
  }

  /** Ends it: stop, stdin closed, and the broker ended by its PID if it is still there shortly after. */
  stop(): void {
    try {
      this.proc.write(`${JSON.stringify({ op: 'stop' })}\n`)
    } catch {
      // gone already
    }
    try {
      this.proc.end()
    } catch {
      // gone already
    }
    const t = setTimeout(() => {
      if (this.proc.alive()) this.proc.kill()
    }, this.times.stopMs)
    t.unref?.()
  }
}

const whoOf = (w: AdminWho) => ({ project: w.project ?? '', job: w.job ?? '', agent: w.agent ?? '', jobId: w.jobId ?? '', approvedBy: w.approvedBy ?? '' })

// ---- Evani.App vouches for its own brokers (S2) ----

/** What a broker's start needs of the voucher. */
export interface VouchDesk {
  ready(): Promise<string> // the pipe's name, once it listens
  allow(brokerPid: number, proof: string): void
  forget(brokerPid: number): void
}

export const VOUCH_PREFIX = '\\\\.\\pipe\\evani-admin-vouch-'

/**
 * Evani.App's main process answers the elevated helper's one question before it serves anything: "did you start
 * broker <pid> and give it this proof?" (rust-shell/admin/src/win/vouch.rs asks). Its pipe is named after this process
 * (the helper checks the pipe's server is the app's process id, which Windows reports) with 256 random bits; a proof
 * is 256 random bits handed to that one broker on its stdin, good for one yes. A program that started a broker of its
 * own never gets one.
 */
export class AdminVoucher implements VouchDesk {
  readonly name: string
  private allowed = new Map<number, string>()
  private server: net.Server | null = null
  private listening: Promise<string> | null = null

  constructor(pid = process.pid, random = randomBytes(32).toString('hex')) {
    this.name = `${VOUCH_PREFIX}${pid}-${random}`
  }

  allow(brokerPid: number, proof: string): void {
    this.allowed.set(brokerPid, proof)
  }
  forget(brokerPid: number): void {
    this.allowed.delete(brokerPid)
  }

  /** The answer to one question line: yes only for a broker Evani.App started, with its own proof, once. */
  answer(line: string): { ok: boolean } {
    let j: any
    try {
      j = JSON.parse(line)
    } catch {
      return { ok: false }
    }
    if (!j || j.vouch !== 1 || !Number.isInteger(j.broker) || typeof j.proof !== 'string' || !HEX64.test(j.proof)) return { ok: false }
    const want = this.allowed.get(j.broker)
    if (!want) return { ok: false }
    const ok = timingSafeEqual(Buffer.from(want, 'utf8'), Buffer.from(j.proof, 'utf8'))
    if (ok) this.allowed.delete(j.broker)
    return { ok }
  }

  ready(): Promise<string> {
    if (this.listening) return this.listening
    this.listening = new Promise<string>((resolve, reject) => {
      const server = net.createServer((sock) => {
        let buf = ''
        sock.setTimeout(15_000, () => sock.destroy())
        sock.on('error', () => sock.destroy())
        sock.on('data', (d) => {
          buf += String(d)
          if (buf.length > 4096) return sock.destroy()
          const i = buf.indexOf('\n')
          if (i < 0) return
          sock.end(`${JSON.stringify(this.answer(buf.slice(0, i)))}\n`)
        })
      })
      server.once('error', (e) => {
        this.listening = null
        this.server = null
        reject(e)
      })
      server.listen(this.name, () => resolve(this.name))
      server.unref()
      this.server = server
    })
    return this.listening
  }

  close(): void {
    this.allowed.clear()
    this.server?.close()
    this.server = null
    this.listening = null
  }
}

// ---- The session ----

export type AdminHelperState = 'off' | 'starting' | 'running'

export interface AdminSessionView {
  helper: AdminHelperState
  helperPid?: number
  since?: number
  lastUse?: number
  signed?: string
}

export interface AdminSessionDeps {
  launch(): BrokerLaunch // a new broker: from the protected copy, or from the install folder to copy it there
  setup(): BrokerSetup | null // null: this copy doesn't know its helper's fingerprints, so nothing starts
  idleMinutes(): number // the helper's own last-resort end (ADMIN_HELPER_IDLE_MINUTES)
  appLog?(n: AdminNote): void // a note no helper could take yet: Evani.App's own log, at once
  now?: () => number
  changed?: () => void
  times?: BrokerTimes
  // Job end replaces the idle end (the owner, 18 Nov 2026): how many jobs' yeses are live now (adminJobsCore.ts). The
  // session stays while any is; it ends when the last one ends. A session no job has held (just switched on, the
  // set-up) ends after `unheldIdleMs` without a command. Unset: no job holds it, the idle end only.
  holds?: () => number
  unheldIdleMs?: number
  ended?: (why: string) => void // the session ended for one of those reasons (the admin log)
  // S2: the notes not yet in a helper's protected log, kept across a restart.
  loadQueue?: () => unknown
  saveQueue?: (notes: AdminNote[]) => void
}

/** At most one session helper; once-only helpers beside it for Windows-prompt commands. */
export class AdminSessions {
  private broker: AdminBroker | null = null
  private starting: Promise<AdminBroker | StartAnswer> | null = null
  private pending: AdminBroker | null = null // the broker waiting for Windows' yes
  private since = 0
  private lastUse = 0
  private generation = 0
  private once = new Set<AdminBroker>()
  private queue: AdminNote[] = []
  private d: AdminSessionDeps
  private held = false // a job's yes held this session open at some point
  private watch: ReturnType<typeof setInterval> | null = null

  constructor(d: AdminSessionDeps) {
    this.d = d
    try {
      this.queue = cleanQueuedNotes(d.loadQueue?.())
    } catch {
      this.queue = []
    }
  }

  private keep(): void {
    try {
      this.d.saveQueue?.(this.queue)
    } catch {
      // Kept in memory.
    }
  }

  /**
   * Whether the session should end now: the last job's yes that held it ended, or (never held) it sat unused for
   * `unheldIdleMs`. Called when a yes starts or ends (adminJobs' changed) and once a minute.
   */
  check(): void {
    const b = this.broker
    if (!b?.running) return
    const live = this.d.holds?.() ?? 0
    if (live > 0) {
      this.held = true
      return
    }
    const idleMs = this.d.unheldIdleMs ?? 45 * 60_000
    const last = this.lastUse || this.since
    const why = this.held ? 'the last approved job ended' : this.now() - last >= idleMs ? `unused for ${Math.round(idleMs / 60_000)} minutes with no approved job` : ''
    if (!why) return
    this.stop()
    this.d.ended?.(why)
  }

  private startWatch(): void {
    if (this.watch) return
    this.watch = setInterval(() => {
      if (!this.broker?.running) {
        if (this.watch) clearInterval(this.watch)
        this.watch = null
        return
      }
      this.check()
    }, 60_000)
    this.watch.unref?.()
  }

  private now(): number {
    return this.d.now?.() ?? Date.now()
  }

  view(): AdminSessionView {
    if (this.broker?.running) return { helper: 'running', helperPid: this.broker.helperPid, since: this.since, lastUse: this.lastUse || this.since, signed: this.broker.signed }
    return { helper: this.starting ? 'starting' : 'off' }
  }

  /** Notes waiting for the next helper (tests and the Settings view). */
  queued(): readonly AdminNote[] {
    return this.queue
  }

  private make(): AdminBroker | StartAnswer {
    const setup = this.d.setup()
    if (!setup) return { ok: false, code: 'no-helper', why: 'this copy of Evani.App doesn’t know its admin helper’s fingerprints, so it won’t start it' }
    try {
      return new AdminBroker(this.d.launch(), setup, this.d.times)
    } catch (e) {
      return { ok: false, code: 'no-helper', why: (e as Error).message || 'the admin helper couldn’t be started' }
    }
  }

  /** A refusal or a No for the admin log: into the running helper's protected log, or queued (and Evani.App's own log) until one starts. */
  note(n: AdminNote): void {
    const b = this.broker?.running ? this.broker : null
    if (b && !this.queue.length && b.note(n)) return
    this.queue = queueNote(this.queue, n)
    this.keep()
    this.d.appLog?.(n)
    if (b) this.flush(b)
  }

  private flush(b: AdminBroker): void {
    const was = this.queue.length
    while (this.queue.length) {
      if (!b.note(this.queue[0])) break
      this.queue.shift()
    }
    if (this.queue.length !== was) this.keep()
  }

  // A start that didn't happen: a No goes into the log; so does a broker refused before any helper could log it.
  private noteStart(a: StartAnswer, req: Pick<AdminRequest, 'command' | 'who'> | null, declinedWhy: string): void {
    if (a.ok) return
    if (a.code === 'declined') this.note(noteOf(req, 'declined', declinedWhy, 'declined'))
    else if (a.code === 'tampered' || a.code === 'peer' || a.code === 'parent') this.note(noteOf(req, `session-${a.code}`, a.why, 'refused'))
  }

  /** The session helper, started (one Windows yes) when there is none. `about` is Evani.App's own line for Windows' prompt. */
  async ensure(about: string, reason: AdminStartReason, req: Pick<AdminRequest, 'command' | 'who'> | null = null): Promise<AdminBroker | StartAnswer> {
    if (this.broker?.running) return this.broker
    if (this.starting) return this.starting
    const made = this.make()
    if (!(made instanceof AdminBroker)) return made
    const gen = ++this.generation
    const b = made
    this.pending = b
    this.starting = b.start('session', about, this.d.idleMinutes(), reason).then((a) => {
      if (this.pending === b) this.pending = null
      if (gen === this.generation) this.starting = null
      if (!a.ok || gen !== this.generation) {
        if (a.ok) b.stop() // switched off while Windows asked
        else this.noteStart(a, req, reason === 'switch' ? DECLINED_SWITCH_WHY : DECLINED_SESSION_WHY)
        this.d.changed?.()
        return a.ok ? ({ ok: false, code: 'ended', why: 'switched off' } as StartAnswer) : a
      }
      this.broker = b
      this.since = this.now()
      this.lastUse = 0
      this.held = (this.d.holds?.() ?? 0) > 0
      this.startWatch()
      this.flush(b)
      b.onEnded(() => {
        if (this.broker === b) this.broker = null
        this.d.changed?.()
      })
      this.d.changed?.()
      return b
    })
    this.d.changed?.()
    return this.starting
  }

  /**
   * One command: in the session (Windows' prompt shows ADMIN_SESSION_ABOUT, whatever the job wrote), or with a helper
   * of its own (Windows asks for that command alone, showing `about`: Evani.App's description and the command, M1).
   */
  async run(mode: 'session' | 'once', req: AdminRequest, about = ''): Promise<AdminHelperAnswer> {
    if (mode === 'once') {
      const made = this.make()
      if (!(made instanceof AdminBroker)) return made.ok ? { ok: false, code: 'ended', why: 'the admin helper ended' } : made
      const b = made
      this.once.add(b)
      b.onEnded(() => this.once.delete(b))
      const s = await b.start('once', about || riskyAbout('it is on the list of risky commands', req.command), idleMinutesOf(0), 'job')
      if (!s.ok) {
        this.noteStart(s, req, DECLINED_ONCE_WHY)
        return s
      }
      this.flush(b)
      const a = await b.run(req)
      b.stop()
      return a
    }
    const b = await this.ensure(ADMIN_SESSION_ABOUT, 'job', req)
    if (!(b instanceof AdminBroker)) return b.ok ? { ok: false, code: 'ended', why: 'the admin helper ended' } : b
    this.lastUse = this.now()
    const a = await b.run(req)
    this.lastUse = this.now()
    this.d.changed?.()
    return a
  }

  /** The session's helper, if one is running (Settings' set-up uses it). */
  current(): AdminBroker | null {
    return this.broker?.running ? this.broker : null
  }

  /**
   * Off, quit: every helper ends now; one still waiting for Windows' yes is dropped when it answers. `switchOff`: the
   * owner switched it off, so a running session's helper first removes the switch's record (S6). Returns whether it
   * could (no session running: the record stays until the next switch-on replaces it; docs/admin-prompts.md).
   */
  stop(o: { switchOff?: boolean } = {}): boolean {
    this.generation++
    this.starting = null
    this.held = false
    if (this.watch) clearInterval(this.watch)
    this.watch = null
    const b = this.broker
    this.broker = null
    const removed = !!(o.switchOff && b?.running && b.switchOff())
    b?.stop()
    this.pending?.stop()
    this.pending = null
    for (const x of this.once) x.stop()
    this.once.clear()
    this.d.changed?.()
    return removed
  }
}

// ---- The one-time set-up's programs ----

const TEMP = /[\\/](temp|tmp)[\\/]|[\\/]appdata[\\/]local[\\/]temp[\\/]/i

/**
 * The programs the firewall set-up covers: the ones found (Node, Python on PATH, ...), each a full path to an .exe
 * outside temporary folders, once each, at most 12 (the helper checks each again).
 */
export function firewallProgramsOf(found: readonly { path: string | null | undefined; name: string }[], isFile: (p: string) => boolean): AdminProgram[] {
  const out: AdminProgram[] = []
  const seen = new Set<string>()
  for (const f of found) {
    const p = String(f.path ?? '').trim()
    if (!/^[a-z]:\\/i.test(p) || !/\.exe$/i.test(p) || TEMP.test(p) || /["'`$\r\n]/.test(p)) continue
    const k = p.toLowerCase()
    if (seen.has(k) || !isFile(p)) continue
    seen.add(k)
    out.push({ path: p, name: f.name.replace(/["'`$\r\n]/g, '').slice(0, 60) || 'program' })
    if (out.length >= 12) break
  }
  return out
}

// ---- The admin log's files ----

/** The admin log's month files to read: this month's and the one before (admin-YYYY-MM.jsonl). */
export function logMonths(now = new Date()): string[] {
  const y = now.getUTCFullYear()
  const m = now.getUTCMonth() // 0-based
  const name = (yy: number, mm: number) => `admin-${yy}-${String(mm + 1).padStart(2, '0')}.jsonl`
  return [name(y, m), m === 0 ? name(y - 1, 11) : name(y, m - 1)]
}
