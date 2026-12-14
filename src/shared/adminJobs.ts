// Owner-approved admin work, one yes per job (SAFE-33, docs/admin-prompts.md; the owner, 18 Nov 2026: "at the start of a
// job, the job should specifically say, hey, this is going to create some administration prompts, are you okay for me to
// accept them all? And that means the entire job has to go ahead"). The plain parts, shared by the main process, the
// Settings screen, the job card, the phone page and the tests:
//
//   - a job asks once, at its start (request_admin_for_job: its purpose and expected steps). Evani.App shows its own
//     card with fixed words, the job's own line quoted separately, in Evani.App and on the paired phone at once, with
//     the same short code on both; the first answer wins.
//   - a yes covers that job's admin steps (the thread and every worker that carries it on) until the job ends, at most
//     ADMIN_JOB_MAX_HOURS, or until the owner revokes it (in the job's thread, in Settings, on the phone).
//   - a No lets the job carry on without admin, and a job without a live yes runs nothing as administrator (SAFE-33).
//   - the always-ask list (adminDenyList.json's "windows-prompt" rules) still asks for each command, shown whole, on
//     the phone only (an answer on this PC could be imitated by a program on it); with no phone, Windows' own prompt.
//   - who approved: the phone by its name, or "on this PC" (the weaker level, said so).
//
// Pure: no Electron, no Node (tweetnacl only), so the main process, the renderer, the phone page and tests load it.

import nacl from 'tweetnacl'
import { handoverWords, type AppHandoverHow } from './adminJobChain'

// ---- Limits ----

export const ADMIN_JOB_MAX_HOURS = 8
export const ADMIN_JOB_MAX_MS = ADMIN_JOB_MAX_HOURS * 3600_000
// A job card waits this long for an answer (like a phone approval); one risky command's card much less: the
// command waits for it.
export const ADMIN_JOB_CARD_MS = 24 * 3600_000
export const ADMIN_COMMAND_CARD_MS = 15 * 60_000
// The session with no live job yes (just switched on, or between jobs) ends after this long without a command:
// the old idle end, now only for a session no job holds open. While a job's yes is live the session stays.
export const ADMIN_UNHELD_IDLE_MINUTES = 45
// The helper's own last-resort end, a little past the longest job yes (proto.rs JOB_IDLE_MAX_MIN).
export const ADMIN_HELPER_IDLE_MINUTES = ADMIN_JOB_MAX_HOURS * 60 + 15
export const PURPOSE_MAX = 200
export const STEP_MAX = 160
export const STEPS_MAX = 8
export const CODE_LENGTH = 6
// Waiting requests at once (all projects): job cards and one-command cards together.
export const ADMIN_OPEN_MAX = 6
// Ended approvals kept for Settings' list and the phone (the admin log keeps every one).
export const ADMIN_ENDED_KEEP = 20
// One always-ask command on the phone is shown whole, as Windows' own prompt must show it (R3; M3 of the 18 Nov review):
// at most this many characters (Windows' prompt's own limit, adminPrompts.ts ADMIN_ABOUT_MAX), lines, and spaces in a
// row; its folder at most ADMIN_CWD_MAX. Anything bigger is refused before it is asked, never shown in part.
export const ADMIN_PHONE_COMMAND_MAX = 600
export const ADMIN_PHONE_LINES_MAX = 12
export const ADMIN_PHONE_SPACE_RUN_MAX = 8
export const ADMIN_PHONE_BLANK_LINES_MAX = 1
export const ADMIN_CWD_MAX = 260
// A phone card that just took the place of another can't be answered for this long (S4): a tap meant for the card
// before never lands on the new one.
export const ADMIN_PHONE_ARM_MS = 1200

// ---- Words (Evani.App's own: a job's words only ever appear quoted, as its own) ----

export const REQUEST_ADMIN_TOOL_NAME = 'request_admin_for_job'
export const REQUEST_ADMIN_TOOL_FULL_NAME = `mcp__vibedeck__${REQUEST_ADMIN_TOOL_NAME}`

export const ADMIN_JOB_YES = 'Yes, for this job'
export const ADMIN_JOB_NO = 'No, carry on without admin'
export const ADMIN_COMMAND_YES = 'Yes, run this one command'
export const ADMIN_COMMAND_NO = 'No, don’t run it'

export const ADMIN_JOB_CARD_TITLE = 'A job asks for owner-approved admin work on this PC'
// Evani.App's own words only: the job's title and plan are shown apart, quoted and labelled as the job's (S5).
export const ADMIN_JOB_CARD_WORDS = `This job needs administrator rights on this PC. If you say yes, it can run its admin steps until it finishes (at most ${ADMIN_JOB_MAX_HOURS} hours). Your yes covers this job and the workers Evani.App itself hands it on to (a switch of its worker, a fresh worker when its memory is full); any other work asks you again. Windows may ask once more to start admin for this session. A few steps still ask you one by one (new accounts, start-up and disk settings, lasting tasks and services, firewall rules, certificates, network routing). Some never run (switching off Defender or the firewall, changing Windows’ admin prompt).`
export const ADMIN_JOB_TITLE_LABEL = 'The job, as it names itself:'
export const ADMIN_JOB_PLAN_LABEL = 'In the job’s own words, it plans to:'
export const adminCodeWords = (code: string, phone: boolean): string =>
  phone ? `Code ${code}: your phone shows the same code.` : `Code ${code}.`
export const ADMIN_PC_ANSWER_NOTE =
  'Answering here on this PC is the weaker way: a program running on this PC could imitate the click. Your phone’s answer is the stronger one.'
export const ADMIN_JOB_CARD_IMPACT = 'Nothing runs as administrator for this job unless you say yes. It carries on without admin if you say no.'

export const ADMIN_COMMAND_CARD_TITLE = 'One risky admin command needs your OK'
export const adminCommandCardWords = (why: string): string =>
  `A job wants to run this ONE command as administrator, in the folder shown below it. It is on the always-ask list (${oneLine(why, 200)}), so your yes for the job doesn’t cover it. Yes runs exactly this command once, in that folder; No stops it.`
export const ADMIN_COMMAND_LABEL = 'The whole command, exactly as it runs:'
export const ADMIN_COMMAND_FOLDER_LABEL = 'In the folder:'
export const ADMIN_COMMAND_NO_FOLDER = 'none given (the admin helper’s own folder)'
export const ADMIN_COMMAND_SCROLL = 'Scroll to the end of the command to answer.'
export const ADMIN_COMMAND_HIDDEN = 'A risky admin command waits for your answer. It is shown only on a phone paired with full access.'
export const ADMIN_COMMAND_LOADING = 'A risky admin command waits for your answer. Getting the whole command from your PC…'
export const ADMIN_PHONE_NEW = 'New request: read it first.'
export const ADMIN_COMMAND_PC_NOTE = 'Only your phone can answer this one: an answer on this PC could be imitated by a program running on it.'

export type AdminApprover = { kind: 'phone'; device: string; deviceId: string } | { kind: 'pc' }

export function approverWords(by: AdminApprover): string {
  if (by.kind === 'phone') return `on your phone (${oneLine(by.device, 60) || 'paired phone'})`
  return 'on this PC (the weaker way)'
}

export type AdminEndWhy = 'job-ended' | 'revoked-thread' | 'revoked-settings' | 'revoked-phone' | 'expired' | 'switched-off' | 'project-removed'

const END_WORDS: Record<AdminEndWhy, string> = {
  'job-ended': 'the job ended',
  'revoked-thread': 'you revoked it in the job’s thread',
  'revoked-settings': 'you revoked it in Settings',
  'revoked-phone': 'you stopped it on your phone',
  expired: `it reached its ${ADMIN_JOB_MAX_HOURS}-hour limit`,
  'switched-off': 'you switched “Approve Windows admin prompts for jobs” off',
  'project-removed': 'its project was removed'
}
export const endWords = (why: AdminEndWhy): string => END_WORDS[why] ?? 'it ended'
export const isEndWhy = (v: unknown): v is AdminEndWhy => typeof v === 'string' && v in END_WORDS

const hoursLeft = (ms: number): string => {
  const min = Math.max(0, Math.ceil(ms / 60_000))
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  const m = min % 60
  return m ? `${h} h ${m} min` : `${h} h`
}

/** The job's thread line while its yes is live. */
export function adminJobLine(g: Pick<AdminJobGrant, 'by' | 'until'>, now: number): string {
  return `Admin approved for this job ${approverWords(g.by)} · ends when the job ends, at most ${hoursLeft(g.until - now)} more`
}
export const ADMIN_REVOKE = 'Revoke'

// ---- What the tool answers (the agent reads these) ----

export const TOOL_WORDS = {
  off: '“Approve Windows admin prompts for jobs” is off in Settings on this PC, so there is nothing to approve and no card was shown. Run admin steps the usual way: Windows asks the owner with its own prompt. It is the owner’s switch: don’t switch it on or ask him to.',
  unavailable: (why: string) => `“Approve Windows admin prompts for jobs” can’t work on this PC (${why}), so no card was shown. Run admin steps the usual way: Windows asks the owner with its own prompt.`,
  notAJob: 'Only a job’s helper can ask for admin rights for its job (the orchestrator delegates admin work to a helper).',
  noPurpose: 'Not asked: say in one plain line what the job needs admin rights for (purpose).',
  approved: (g: Pick<AdminJobGrant, 'by' | 'until'>, now: number) =>
    `The owner said yes ${approverWords(g.by)}: this job may use run_as_admin until it ends, at most ${hoursLeft(g.until - now)} more, or until he revokes it. Each command on the always-ask list still needs his own yes for it, and some are never run (SAFE-33). Don’t ask again.`,
  already: (g: Pick<AdminJobGrant, 'by' | 'until'>, now: number) =>
    `Already approved ${approverWords(g.by)} for this job: run_as_admin works until the job ends, at most ${hoursLeft(g.until - now)} more. Don’t ask again.`,
  declined: 'The owner said No: this job carries on without admin. Don’t call run_as_admin and don’t ask again; do what you can without admin rights, and say in your report what needed them.',
  declinedBefore: 'The owner already said No for this job: carry on without admin. Don’t ask again.',
  ended: (why: AdminEndWhy) => `This job’s admin approval has ended (${endWords(why)}), and a job asks only once. Carry on without admin, and say in your report what still needed it.`,
  tooMany: `Not asked: ${ADMIN_OPEN_MAX} admin approvals already wait for the owner. Try again later, or carry on without admin.`,
  expired: 'Not answered: the admin approval card ran out without an answer. Carry on without admin.',
  cancelled: 'The admin approval was called off (the job ended, or the switch was turned off). Carry on without admin.',
  waiting: (id: string) =>
    `Still waiting for the owner’s answer (admin approval ${id}), in Evani.App or on his phone. His answer will reach you as a message; carry on with the parts that need no admin meanwhile.`
}

// ---- Records ----

/** A waiting request: a job's one yes, or one always-ask command (phone only). */
export interface AdminJobRequest {
  id: string
  kind: 'job'
  projectId: string
  projectName: string
  jobId: string // the job: its first worker's id (src/shared/adminJobChain.ts: Evani.App's own hand-overs share it)
  agentId: string // the worker that asked
  agentTask?: string // its own task line
  jobTitle: string
  purpose: string
  steps: string[]
  code: string
  nonce: string // 32 random bytes, hex
  createdAt: number
  expiresAt: number
}

export interface AdminCommandRequest {
  id: string
  kind: 'command'
  projectId: string
  projectName: string
  jobId: string
  agentId: string
  jobTitle: string
  grantId: string // the job's yes it runs under: a phone's Yes counts only while that yes is still live (M2)
  command: string // shown whole
  cwd: string // the folder it runs in, shown with it ('' none given)
  timeoutMs: number // its time limit, as the helper is told it
  rule: string
  why: string
  commandHash: string // commandHashOf(command, cwd, timeoutMs)
  code: string
  nonce: string
  createdAt: number
  expiresAt: number
}

export type AdminRequestRecord = AdminJobRequest | AdminCommandRequest

/** A job's yes, live until `until`, the job's end or a revoke. */
export interface AdminJobGrant {
  id: string // the request's id
  projectId: string
  projectName: string
  jobId: string
  agentId: string
  jobTitle: string
  purpose: string
  purposeHash: string
  steps: string[]
  code: string
  by: AdminApprover
  at: number
  until: number
  ended?: { at: number; why: AdminEndWhy }
  // Who it covers (M1): the worker that asked, and each worker Evani.App itself handed the job on to, as each first used
  // it (src/shared/adminJobChain.ts). Shown in Settings and on the phone; each one joining is in the admin log.
  members?: AdminJobMember[]
}

export interface AdminJobMember {
  agentId: string
  task: string
  how: AppHandoverHow | 'asked'
  at: number
}

/** A job the owner said No to: it carries on without admin and isn't asked again. */
export interface AdminJobNo {
  jobId: string
  projectId: string
  at: number
  by: AdminApprover
}

export const grantLive = (g: Pick<AdminJobGrant, 'ended' | 'until'>, now: number): boolean => !g.ended && now < g.until

/** The job card's own fields in Evani.App (AskRequest.adminJob; AdminJobCard.tsx draws it). */
export interface AdminJobCard {
  requestId: string
  code: string
  jobTitle: string
  purpose: string // the job's own words, shown quoted
  steps: string[]
  phone: boolean // a phone was paired when it was raised: "your phone shows the same code"
  maxHours: number
}

export const adminJobCardOf = (r: AdminJobRequest, phone: boolean): AdminJobCard => ({
  requestId: r.id,
  code: r.code,
  jobTitle: r.jobTitle,
  purpose: r.purpose,
  steps: [...r.steps],
  phone,
  maxHours: ADMIN_JOB_MAX_HOURS
})

/** The card's key in Evani.App's card desk. */
export const adminJobKey = (requestId: string): string => `adminjob:${requestId}`
export const isAdminJobKey = (key: unknown): key is string => typeof key === 'string' && key.startsWith('adminjob:')

// ---- Plain checks ----

export function oneLine(v: unknown, max: number): string {
  if (typeof v !== 'string') return ''
  const flat = Array.from(v, (c) => { const n = c.charCodeAt(0); return n < 32 || n === 127 || n === 0x2028 || n === 0x2029 ? ' ' : c }).join('')
  return flat.replace(/\s+/g, ' ').trim().slice(0, max)
}

/** The tool's input, as the card will show it: one plain purpose line and up to STEPS_MAX short steps. */
export function cleanJobInput(purpose: unknown, steps: unknown): { purpose: string; steps: string[] } | null {
  const p = oneLine(purpose, PURPOSE_MAX)
  if (!p) return null
  const list = (Array.isArray(steps) ? steps : typeof steps === 'string' ? steps.split(/\r?\n/) : [])
    .map((s) => oneLine(s, STEP_MAX))
    .filter(Boolean)
    .slice(0, STEPS_MAX)
  return { purpose: p, steps: list }
}

const CODE_ALPHABET = 'ACDEFHJKMNPRTUVWXY3479' // no look-alikes (0/O, 1/I/L, 2/Z, 5/S, 6/G, 8/B)

const hexBytes = (hex: string): Uint8Array => {
  const clean = /^[0-9a-f]*$/i.test(hex) && hex.length % 2 === 0 ? hex : ''
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  return out
}
const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s)

/** The short code both screens show for one request: from its nonce, "K7Q-4MX". */
export function shortCodeOf(nonceHex: string): string {
  const h = nacl.hash(hexBytes(nonceHex))
  let s = ''
  for (let i = 0; s.length < CODE_LENGTH; i++) s += CODE_ALPHABET[h[i] % CODE_ALPHABET.length]
  return `${s.slice(0, 3)}-${s.slice(3)}`
}

/**
 * The fingerprint of what the owner said yes to: the first 32 bytes of SHA-512 (tweetnacl's, the same on the phone and in
 * the helper: ring's SHA-512) over the purpose and each step, one per line. Hex.
 */
export function purposeHashOf(purpose: string, steps: readonly string[]): string {
  return toHex(nacl.hash(utf8([purpose, ...steps].join('\n'))).slice(0, 32))
}
/**
 * What a phone's yes for ONE always-ask command covers, as one text (M3): the command exactly as it runs, the folder it
 * runs in and its time limit. The helper builds the same text itself (proto.rs approval_text) and checks the fingerprint.
 */
export const approvalTextOf = (command: string, cwd: string, timeoutMs: number): string => `evani-admin-approval/1\ncwd=${cwd}\ntimeoutMs=${Math.max(0, Math.floor(timeoutMs))}\n${command}`
/** The fingerprint of that text (the first half of SHA-512, hex). */
export const commandHashOf = (command: string, cwd = '', timeoutMs = 0): string => toHex(nacl.hash(utf8(approvalTextOf(command, cwd, timeoutMs))).slice(0, 32))

// ---- What the owner sees must be what runs (M3) ----

// Characters that draw as nothing, or move or hide what follows: control characters other than tab and a line break,
// Unicode format characters (zero-width ones, direction marks, embeddings, overrides and isolates, the byte-order mark,
// tags), line and paragraph separators, spaces other than the plain one, fillers, variation selectors and private-use
// characters. And (R2-S3 of the second review) what could pass for another letter: a risky command and its folder may
// hold only plain text (printable ASCII, a tab, a line break) and ordinary accented Latin letters (PLAIN_LATIN: "Données",
// "José", "Łódź"), never a combining mark (an accent or overlay drawn onto the letter before it), the blank braille sign or
// a letter or sign from another script or a styled form that can look like a Latin one (Cyrillic "а", Greek "ο", the
// Kelvin sign "K", fullwidth or mathematical letters, a dotless "ı"). The helper refuses the same list before it honours
// a phone's yes (proto.rs shows_plainly); both are tested on tests/fixtures/admin-plain-text-cases.json.
const HIDDEN_RANGES: readonly [number, number][] = [
  [0x00, 0x08], [0x0b, 0x0c], [0x0e, 0x1f], [0x7f, 0x9f], [0xa0, 0xa0], [0xad, 0xad], [0x034f, 0x034f], [0x061c, 0x061c],
  [0x115f, 0x1160], [0x1680, 0x1680], [0xd800, 0xdfff], [0x180b, 0x180e], [0x2000, 0x200f], [0x2028, 0x202f], [0x205f, 0x206f], [0x3000, 0x3000],
  [0x3164, 0x3164], [0xe000, 0xf8ff], [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xfff0, 0xfffb], [0x1bca0, 0x1bca3],
  [0x1d173, 0x1d17a], [0xe0000, 0xe0fff], [0xf0000, 0x10ffff]
]
const FORMAT = /[\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/u
const MARK = /\p{M}/u
// Ordinary accented Latin letters: Latin-1's letters (not × or ÷) and Latin Extended-A, less the dotless i, the kra and
// the long s, which pass for i, k and f; and (R3-S2) the two look-alike pairs: Ð (U+00D0) and Đ (U+0110) draw the same, and
// Ŀ/ŀ (U+013F, U+0140) can pass for L· and l·. The same list as proto.rs PLAIN_LATIN.
const PLAIN_LATIN: readonly [number, number][] = [[0xc0, 0xcf], [0xd1, 0xd6], [0xd8, 0xf6], [0xf8, 0x10f], [0x111, 0x130], [0x132, 0x137], [0x139, 0x13e], [0x141, 0x17e]]

/** The first character that would make what is drawn differ from what runs, or pass for another, in words, or null. */
export function hiddenCharacterOf(s: string): string | null {
  const text = String(s ?? '')
  for (let i = 0; i < text.length; i++) {
    const cp = text.codePointAt(i)!
    if (cp > 0xffff) i++
    if (cp === 0x09 || cp === 0x0a) continue
    if (cp === 0x0d) {
      if (text.charCodeAt(i + 1) === 0x0a) continue
      return 'a carriage return not followed by a line break'
    }
    const hex = `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`
    const ch = String.fromCodePoint(cp)
    if (HIDDEN_RANGES.some(([a, b]) => cp >= a && cp <= b) || FORMAT.test(ch)) return `an invisible or reordering character (${hex})`
    if (cp <= 0x7e) continue
    if (MARK.test(ch)) return `a combining mark (${hex}), which changes how the letter before it looks`
    if (!PLAIN_LATIN.some(([a, b]) => cp >= a && cp <= b)) return `a letter or sign from outside plain Latin text (${hex}), which can look like another letter`
  }
  return null
}

/**
 * Why one always-ask command can't be put to the phone (it couldn't be shown whole, plainly, with its folder), or null.
 * Like Windows' own prompt (R3): never shown in part, so it is refused instead.
 */
export function adminShowProblem(command: string, cwd: string): string | null {
  const hidden = hiddenCharacterOf(command)
  if (hidden) return `the command has ${hidden}, so what your phone shows could differ from what runs`
  const inFolder = hiddenCharacterOf(cwd)
  if (inFolder) return `its folder has ${inFolder}`
  if (/[\r\n]/.test(cwd) || cwd.length > ADMIN_CWD_MAX) return `its folder can’t be shown whole (at most ${ADMIN_CWD_MAX} characters on one line)`
  if (command.length > ADMIN_PHONE_COMMAND_MAX) return `your phone shows at most ${ADMIN_PHONE_COMMAND_MAX} characters of a risky command, and this one has ${command.length}, so you could not see all of it before saying yes`
  const lines = command.split(/\r?\n/)
  if (lines.length > ADMIN_PHONE_LINES_MAX) return `it has ${lines.length} lines, more than the ${ADMIN_PHONE_LINES_MAX} your phone shows at once`
  if (new RegExp(`[ \\t]{${ADMIN_PHONE_SPACE_RUN_MAX + 1},}`).test(command)) return `it has a long run of spaces, which could push part of it out of sight`
  if (new RegExp(`(?:\\r?\\n[ \\t]*){${ADMIN_PHONE_BLANK_LINES_MAX + 2},}`).test(command)) return 'it has blank lines, which could push part of it out of sight'
  return null
}
export const ADMIN_NOT_SHOWN_RULE = 'not-shown-whole'
export const adminNotShownWhy = (why: string, problem: string): string => `it is on the list of risky commands (${why}), and ${problem}`

// ---- What a phone is told (src/renderer/src/remote/AdminApprovals.tsx; remoteApiCore.ts admin.*) ----

export interface AdminApprovalView {
  id: string
  kind: 'job' | 'command'
  projectId: string
  project: string
  thread: string // the job's title
  purpose?: string // job: in its own words
  steps?: string[]
  command?: string // command: the whole command ('' with `hidden`: a view-only phone, S6)
  cwd?: string // command: the folder it runs in ('' none given)
  hidden?: boolean // command: not sent to this phone (it can only view)
  why?: string
  code: string
  createdAt: number
  expiresAt: number
}

export interface AdminGrantView {
  id: string
  projectId: string
  project: string
  thread: string
  by: string // approverWords
  at: number
  until: number
  workers: string[] // who it covers, in plain words (M1): "the worker that asked", "Evani.App handed it over …"
}

export interface AdminPhoneList {
  waiting: AdminApprovalView[]
  active: AdminGrantView[]
  newPhones?: string[] // S8: phones paired since the switch was turned on (job cards only), by name
}
export const adminNewPhonesWords = (names: readonly string[]): string =>
  `Paired since admin was switched on, so it answers job cards only, not risky commands: ${names.map((n) => `“${oneLine(n, 40)}”`).join(', ')}. Not yours? Revoke it in Settings on your PC.`

export const viewOfRequest = (r: AdminRequestRecord): AdminApprovalView =>
  r.kind === 'job'
    ? { id: r.id, kind: 'job', projectId: r.projectId, project: r.projectName, thread: r.jobTitle, purpose: r.purpose, steps: [...r.steps], code: r.code, createdAt: r.createdAt, expiresAt: r.expiresAt }
    : { id: r.id, kind: 'command', projectId: r.projectId, project: r.projectName, thread: r.jobTitle, command: r.command, cwd: r.cwd, why: r.why, code: r.code, createdAt: r.createdAt, expiresAt: r.expiresAt }

/** Who a yes covers, in plain words, oldest first (Settings, the phone). */
export const membersWords = (g: Pick<AdminJobGrant, 'members' | 'agentId'>): string[] =>
  (g.members?.length ? g.members : [{ agentId: g.agentId, task: '', how: 'asked' as const, at: 0 }]).slice(0, 20).map((m) => (m.how === 'asked' ? handoverWords('asked') : `${handoverWords(m.how)}${m.task ? `: “${oneLine(m.task, 80)}”` : ''}`))

export const viewOfGrant = (g: AdminJobGrant): AdminGrantView => ({ id: g.id, projectId: g.projectId, project: g.projectName, thread: g.jobTitle, by: approverWords(g.by), at: g.at, until: g.until, workers: membersWords(g) })

export const ADMIN_ID_RE = /^[A-Za-z0-9_.:@-]{1,200}$/
const ID = ADMIN_ID_RE
export const ADMIN_CODE_RE = /^[A-Z0-9]{3}-[A-Z0-9]{3}$/
const CODE_RE = ADMIN_CODE_RE
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)
const text = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined)

/** The list as it goes out (PC) or comes in (phone): anything odd is dropped. */
export function cleanAdminPhoneList(v: unknown): AdminPhoneList {
  const o = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const waiting: AdminApprovalView[] = []
  for (const raw of Array.isArray(o.waiting) ? o.waiting.slice(0, ADMIN_OPEN_MAX * 2) : []) {
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    if (typeof r.id !== 'string' || !ID.test(r.id) || typeof r.projectId !== 'string' || !ID.test(r.projectId)) continue
    if ((r.kind !== 'job' && r.kind !== 'command') || typeof r.code !== 'string' || !CODE_RE.test(r.code)) continue
    const createdAt = num(r.createdAt)
    const expiresAt = num(r.expiresAt)
    if (createdAt === undefined || expiresAt === undefined) continue
    const base = { id: r.id, kind: r.kind, projectId: r.projectId, project: text(r.project, 200) ?? '', thread: text(r.thread, 300) ?? '', code: r.code, createdAt, expiresAt } as AdminApprovalView
    if (r.kind === 'job') {
      const purpose = text(r.purpose, PURPOSE_MAX)
      if (!purpose) continue
      const steps = (Array.isArray(r.steps) ? r.steps : []).filter((s): s is string => typeof s === 'string' && s.length <= STEP_MAX).slice(0, STEPS_MAX)
      waiting.push({ ...base, purpose, steps })
    } else {
      // A view-only phone gets no command (S6); every other one gets it whole and plain, with its folder, or not at all
      // (M3: what the phone shows is what runs).
      const why = text(r.why, 400) ?? ''
      if (r.hidden === true) {
        waiting.push({ ...base, command: '', cwd: '', hidden: true, why })
        continue
      }
      const command = text(r.command, ADMIN_PHONE_COMMAND_MAX)
      const cwd = r.cwd === undefined ? '' : text(r.cwd, ADMIN_CWD_MAX)
      if (!command || cwd === undefined || adminShowProblem(command, cwd)) continue
      waiting.push({ ...base, command, cwd, why })
    }
  }
  const active: AdminGrantView[] = []
  for (const raw of Array.isArray(o.active) ? o.active.slice(0, 50) : []) {
    if (!raw || typeof raw !== 'object') continue
    const g = raw as Record<string, unknown>
    const at = num(g.at)
    const until = num(g.until)
    if (typeof g.id !== 'string' || !ID.test(g.id) || typeof g.projectId !== 'string' || !ID.test(g.projectId) || at === undefined || until === undefined) continue
    const workers = (Array.isArray(g.workers) ? g.workers : []).filter((w): w is string => typeof w === 'string' && w.length <= 300).slice(0, 20)
    active.push({ id: g.id, projectId: g.projectId, project: text(g.project, 200) ?? '', thread: text(g.thread, 300) ?? '', by: text(g.by, 200) ?? '', at, until, workers })
  }
  const newPhones = (Array.isArray(o.newPhones) ? o.newPhones : []).filter((n): n is string => typeof n === 'string' && n.length > 0 && n.length <= 120).slice(0, 10)
  return { waiting, active, ...(newPhones.length ? { newPhones } : {}) }
}

/** A phone's answer: yes or no, and nothing else (null). */
export function cleanAdminDecision(v: unknown): { yes: boolean } | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  if (o.verdict !== 'yes' && o.verdict !== 'no') return null
  return { yes: o.verdict === 'yes' }
}

// ---- The admin log's job lines (Evani.App's notes; the helper copies them into its protected log) ----

// job-joined: a worker Evani.App handed the job on to first used its yes (M1); job-restored: a live yes kept across a
// restart, written when the next session's helper starts (S1).
export type AdminJobLogKind = 'job-approved' | 'job-declined' | 'job-ended' | 'job-joined' | 'job-restored' | 'command-approved' | 'command-declined'
export const ADMIN_JOB_LOG_KINDS: readonly AdminJobLogKind[] = ['job-approved', 'job-declined', 'job-ended', 'job-joined', 'job-restored', 'command-approved', 'command-declined']
