// Crash and error reports (src/main/crashReport.ts): what the window sees, and
// the words on the card and in Settings. Pure data, so tests and both sides
// can load it.
//
// Nothing is uploaded without consent: a report waits ('ask') until you say
// Send, Don't send or Always send on the card, or "Send crash reports" is on in
// Settings › General. Without a report address, reports stay on this computer
// and Settings offers "Save report to file".

// What the card offers for how much to send.
//   errors  the error details only (version, system, the error and its stack,
//           the last log lines), scrubbed on this computer first
//   full    also the crash data (the minidump) when there is one: a snapshot of
//           the app's memory, which can hold bits of what was on screen
export type CrashDetail = 'errors' | 'full'

export type CrashChoice = 'send' | 'dont' | 'always'

// Where a report is: waiting for your answer, waiting to go (with retries),
// sent, not sent (you said no), or turned away by the collector.
export type CrashStatus = 'ask' | 'queued' | 'sent' | 'declined' | 'rejected'

// What went wrong.
export type CrashKind =
  | 'main-exception' // an error nothing caught in the main process
  | 'main-rejection' // a promise nothing caught in the main process
  | 'window-error' // an error nothing caught in the window
  | 'window-rejection'
  | 'window-gone' // the window's process stopped
  | 'page-gone' // another page's process stopped (Browser tab, App Studio)
  | 'process-gone' // a helper process stopped (graphics, network, utility)
  | 'native-crash' // a crash file Electron's crash reporter wrote (found at the next start)
  | 'feedback' // something you wrote in the Feedback form (feedback.ts); sent on your Send, never kept as a crash
  | 'commons-send' // Evani.commons couldn't reach the Evani server or send a design (commonsCore.ts reportError); the app kept running
  | 'stuck-task' // a task the repair ladder couldn't get going again (threadRepair.ts rung 3); the app kept running
  | 'workflow-failed' // a step of one of Evani's own workflows failed for a helper (workflow.ts, docs/evani-workflow.md); the app kept running
  | 'commons-repair' // an Evani.commons column's root-cause repair didn't fix its cause, or the cause is Evani.App's own (commons/rootRepair.ts); the app kept running

// Report schema: 2 since 'stuck-task' and its `stuck` fields (2026-10-25). Schema 1 reports (kept on
// this computer from before, or from older copies) read the same: every newer field is optional.
export const CRASH_SCHEMA = 2
export const CRASH_SCHEMAS: readonly number[] = [1, 2]

// What a stuck-task report says about the task, from Evani.App's own records: ids, its step, its review
// status and the repair ladder's tries. Never a prompt, chat text or file contents; strings are short
// and scrubbed like the rest of the report.
export interface StuckTaskInfo {
  thread: string // its latest worker's id
  workers: string[] // every worker of the thread, oldest first (at most 8)
  worker?: string // its worker's kind, e.g. "opus-high"
  step?: { index: number; label: string } // the open (or blocked) step of its plan
  waiting?: string // why it sat in Needs help or Pending action, e.g. "shared review not run"
  review?: {
    status: string // the shared review: pending, stale, issues, reviewing, passed, capped...
    source: string // which review: "shared review (QQ) of its request"
    request?: string // the request's id (a random id, no words)
    rounds?: { full: number; cap: number }
    auto?: 'retrying' | 'blocked' // Evani.App starting it by itself
    autoReason?: string // why that couldn't start, in plain words
    issues?: string[] // its open issues, one short line each
  }
  ladder: {
    retried: number // rung 1
    fresh: number // rung 2
    attempts: { at: number; run: string; by: string; action: string; detail?: string }[] // oldest first, at most 12
  }
}

export interface CrashReportSummary {
  id: string
  kind: CrashKind
  time: number
  status: CrashStatus
  crash: boolean // the app or its window stopped (not just an error)
  hasDump: boolean
  title: string // one plain line, already scrubbed
  count: number // the same error again in the same run
}

export interface CrashView {
  sendAlways: boolean // Settings › General › Send crash reports
  detail: CrashDetail
  endpointSet: boolean // somewhere to send them
  endpointFrom: 'setting' | 'build' | 'env' | 'none'
  endpoint: string // the address (no secrets in it)
  reports: CrashReportSummary[] // newest first
  ask: number // waiting for an answer
  askCrash: boolean // one of those is the app closing unexpectedly
  queued: number
  preview: string // what the first waiting report would send (scrubbed JSON, shortened)
}

export const KEEP_REPORTS = 20
export const LOG_TAIL_LINES = 200

export const CARD_TITLE_CRASH = 'Evani.App closed unexpectedly.'
export const CARD_TITLE_ERROR = 'Evani.App ran into a problem.'
export const CARD_QUESTION = 'Send a crash report so we can fix it?'
export const DETAIL_LABEL: Record<CrashDetail, string> = {
  errors: 'Error details only',
  full: 'Include crash data'
}
export const DETAIL_HINT: Record<CrashDetail, string> = {
  errors: 'The error, its place in the code, your app version and system, which part of the window was open and the last few buttons pressed (by their names in the app, never what you wrote), and recent log lines. Your name, email addresses, folder paths and keys are removed first.',
  full: 'Also a snapshot of the app’s memory when it crashed. It can contain bits of what was on screen, such as part of a chat or an email.'
}

export const KIND_TITLE: Record<CrashKind, string> = {
  'main-exception': 'An error in the app’s background part',
  'main-rejection': 'An unfinished task failed in the app’s background part',
  'window-error': 'An error in the app’s window',
  'window-rejection': 'An unfinished task failed in the app’s window',
  'window-gone': 'The app’s window stopped',
  'page-gone': 'A page inside the app stopped',
  'process-gone': 'A helper process stopped',
  'native-crash': 'Evani.App closed unexpectedly',
  feedback: 'Feedback you wrote',
  'stuck-task': 'A task got stuck and couldn’t be repaired',
  'commons-send': 'Evani.commons couldn’t reach the Evani server or send a design',
  'workflow-failed': 'One of Evani’s own workflows failed for a helper',
  'commons-repair': 'An Evani.commons repair couldn’t fix why a design kept failing'
}

export const isCrashKind = (k: CrashKind): boolean => k === 'native-crash' || k === 'window-gone'

export const detailOf = (v: unknown): CrashDetail => (v === 'full' ? 'full' : 'errors')

// ---- Feedback (src/main/feedback.ts, FeedbackDialog.tsx) ----
//
// The Feedback button in the sidebar opens a form. A feedback report goes
// through the same pipeline as a crash report (scrubbed on this computer, kept
// in the same folder, retried with the same back-off, sent to the same
// collector), with two differences: pressing Send IS the consent for that one
// message (even with Send crash reports off), and the newest 20 feedback
// messages are kept next to, not among, the 20 crash reports.

export type FeedbackCategory = 'bug' | 'idea' | 'other'
export const FEEDBACK_CATEGORIES: { id: FeedbackCategory; label: string }[] = [
  { id: 'bug', label: 'Bug' },
  { id: 'idea', label: 'Idea' },
  { id: 'other', label: 'Other' }
]
export const KEEP_FEEDBACK = 20
export const FEEDBACK_MAX_CHARS = 4000
export const FEEDBACK_SHOT_MAX_BYTES = 4 * 1024 * 1024 // under the collector's 5 MB cap, with room for the message

export const categoryOf = (v: unknown): FeedbackCategory => (v === 'bug' || v === 'idea' ? v : 'other')

// What the form hands to the app.
export interface FeedbackDraft {
  category: FeedbackCategory
  message: string
  contactEmail?: string // typed in its own field; kept as typed, only if filled in
  screenshotToken?: string // from capture(): the picture the user chose to attach
}

// What a feedback report carries (inside the report, after scrubbing).
export interface FeedbackPayload {
  category: FeedbackCategory
  message: string // scrubbed: emails, your name, folder paths, keys and tokens removed
  contactEmail?: string
  screenshot?: { file: string; bytes: number; width: number; height: number } // the picture itself goes beside the report
}

export interface FeedbackShot {
  token: string
  preview: string // a small picture as a data: address, for the form
  bytes: number
  width: number
  height: number
}

// How a press of Send ended.
//   sent     the collector has it
//   held     saved here; it will go when Evani.App is back online (retried with back-off)
//   local    saved here; no feedback address is set yet, so it waits until the service is on
//   failed   the collector turned it down (it stays on this computer; Save to file keeps a copy)
export type FeedbackOutcome = 'sent' | 'held' | 'local' | 'failed'
export interface FeedbackResult {
  id: string
  outcome: FeedbackOutcome
  detail?: string // why, in plain words, for held and failed
}

export interface FeedbackView {
  endpointSet: boolean
  waiting: number // feedback saved here and not sent yet
}

export interface FeedbackPreview {
  json: string // exactly what would go, shortened for the screen
  endpointSet: boolean
}

export const FEEDBACK_WORDS = {
  title: 'Send feedback',
  screenshotNote: 'Takes a picture of this window as it looks now (the form steps aside for a moment). It may show chats, files or emails on screen, and a picture can’t be scrubbed like text, so check it first.',
  messageNote: 'Your name, email addresses, folder paths, keys and tokens are removed from your message before it leaves this computer.',
  contactNote: 'Only if you’d like a reply. It’s sent exactly as you type it, and only if you fill it in.',
  noServiceNote: 'Evani.App’s feedback service isn’t switched on yet. Your feedback is saved on this computer and sent once it is.',
  sent: 'Sent, thanks',
  held: 'Saved, will send when you’re back online',
  local: 'Saved on this computer. It will be sent once Evani.App’s feedback service is on.',
  failed: 'Couldn’t send'
} as const
