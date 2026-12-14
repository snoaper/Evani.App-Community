// Which job and which message a safety-check stop (or model-switch notice) in the orchestrator
// chat came from: the job's name and the first few words of the stopped message, so the notice
// can say "From “Join tidy: look-pad switch”: “Checking on Join tidy…”" with links that jump to
// the message (its chat item) or open the thread. Pure, no Electron (tests/noticeSource.test.mjs).
//
// The stopped turn is known by what it was sent (chat.ts turnSent: your message, or one Evani.App
// sent by itself such as a check-in) or, for a turn a finished worker's notification started (no
// message of ours in it), by that notification's task id.

export interface NoticeSource {
  label: string // the job's name (a thread's task), or "Your message" when it belongs to no job
  words?: string // the first few words of the stopped message, plain
  itemId?: string // the message's item in the chat (data for the jump)
  threadId?: string // the thread it is about (opens it)
}

export interface SourceRun {
  id: string
  task: string
  workerModelJob?: string
  startedAt?: number
  continues?: string
}

export interface SourceSent {
  text: string
  itemId?: string
  options?: { shown?: string; thread?: string; recoveryOf?: string; workerModelJob?: string; auto?: boolean; safeguardAttempt?: number }
}

export const SOURCE_WORDS = 8

const clean = (s: string): string =>
  String(s ?? '')
    .replace(/<[^>]{1,80}>[\s\S]*?<\/[^>]{1,80}>/g, ' ') // hidden blocks (a lead, a note)
    .replace(/<[^>]*>/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

// The first `n` words, with an ellipsis when there were more.
export function firstWords(text: string, n = SOURCE_WORDS): string {
  const words = clean(text).split(' ').filter(Boolean)
  if (!words.length) return ''
  const joined = words.slice(0, n).join(' ')
  const head = joined.slice(0, 90)
  return words.length > n || joined.length > 90 ? `${head.replace(/[.,;:!?\s]+$/, '')}…` : head
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)

// The job a message belongs to: the worker it carries on, the thread it relays to, or the newest
// thread of its job (the head of that job's threads).
function runFor(o: SourceSent['options'], runs: readonly SourceRun[]): SourceRun | undefined {
  if (!o) return undefined
  const byId = (id?: string) => (id ? runs.find((r) => r.id === id) : undefined)
  const direct = byId(o.recoveryOf) ?? byId(o.thread)
  if (direct) return direct
  if (!o.workerModelJob) return undefined
  const ofJob = runs.filter((r) => r.workerModelJob === o.workerModelJob)
  // The head: one no other run of the job carries on, newest first.
  const carried = new Set(ofJob.map((r) => r.continues).filter(Boolean))
  return [...ofJob].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0)).find((r) => !carried.has(r.id)) ?? ofJob[0]
}

// A worker's notification (a turn Claude Code started by itself when a worker finished): its task id.
export function notificationTaskId(text: string): string | null {
  if (!/<task-notification>/.test(text)) return null
  return text.match(/<task-id>\s*([^<\s]+)\s*<\/task-id>/)?.[1] ?? null
}
const notificationSummary = (text: string): string => clean(text.match(/<summary>([\s\S]*?)<\/summary>/)?.[1] ?? '')

// Where a stopped turn came from, or null when nothing is known (a notice then reads as before).
export function stopSource(o: { sent: readonly SourceSent[]; notification?: string | null; runs: readonly SourceRun[] }): NoticeSource | null {
  // The message that started the request (resent copies carry the same words).
  const first = o.sent[0]
  if (first) {
    const run = o.sent.map((s) => runFor(s.options, o.runs)).find(Boolean)
    const words = firstWords(first.options?.shown ?? first.text)
    return {
      label: run ? clip(run.task.replace(/\s+/g, ' ').trim(), 80) : first.options?.auto ? 'A message Evani.App sent' : 'Your message',
      ...(words ? { words } : {}),
      ...(first.itemId ? { itemId: first.itemId } : {}),
      ...(run ? { threadId: run.id } : {})
    }
  }
  const note = o.notification ?? ''
  const taskId = notificationTaskId(note)
  if (!taskId) return null
  const run = o.runs.find((r) => r.id === taskId)
  const words = firstWords(notificationSummary(note))
  return {
    label: run ? clip(run.task.replace(/\s+/g, ' ').trim(), 80) : 'A worker’s report',
    ...(words ? { words } : {}),
    ...(run ? { threadId: run.id } : {})
  }
}

// The plain line under a notice: where it came from (the links are drawn from the same fields).
export function sourceLine(s: NoticeSource): string {
  return `From “${s.label}”${s.words ? `: “${s.words}”` : ''}`
}

// Whether you need to do anything, in plain words, for each stop notice.
export const NO_ACTION = 'Nothing needs doing from you.'
export const PICK_ACTION = 'You need to pick one of the choices below to carry it on.'
export const RESEND_ACTION = 'You need to send that message again to carry it on.'
