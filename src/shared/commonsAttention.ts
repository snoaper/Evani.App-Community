// Evani.commons' "attention" read (3 Dec 2026): only the Workshop columns that are blocked, failed or need attention, each
// with what an agent needs to find out why, and nothing else. Evani.Dev's full "state" read had grown over the custom tab
// answer cap (1 MB then) with its many columns, so an agent root-causing its blocked items could not read anything at all.
// This one stays small: per column its number, block (asset@style), state word, whether it needs the owner or clears by
// itself, the reason, and its last log lines. It sorts a column the way the tab's Workshop does (view/attention.js
// CF.statusOf / CF.attentionOf, view/cards.js CF.finishedOf), from the same state() columns, so the agent sees what the
// owner's Blocked section shows. Pure: no Node, no Electron. tests/commonsAttention.test.mjs.

export const ATTENTION_LOG_LINES = 10
export const ATTENTION_LOG_MAX = 30
const LINE_CHARS = 300
const REASON_CHARS = 1200
const WORK_STEPS = ['check_online', 'build', 'review', 'fold', 'pack', 'send']

// The bits of a state() column this read looks at (src/main/commons/index.ts FlowState.columns).
export interface AttentionColumnIn {
  column: string
  block: string
  step: string
  n?: number
  round?: string | null
  touched?: string
  tries?: { fails?: number; retry_at?: string | null } | null
  wait?: { reason: string; until?: string; words?: string } | null
  stop?: { by?: string; why?: string; at?: string } | null
  blocked?: { code?: string; words?: string } | null
  submit?: { can: boolean; words: string } | null
  rejected?: { round: number; dismissed?: string; expired?: string } | null
  handin?: { state?: string; words?: string } | null
  line?: string
  // The round's one final result (4 Dec 2026, docs/evani-commons.md 5.66): its state, plain line and, when it failed, 5 Whys.
  outcome?: { round?: string | null; state?: string; code?: string; words?: string; whys?: string[] } | null
}
export interface AttentionEventIn {
  at: string
  column?: string
  type: string
  words: string
}

// blocked          the machine blocked it: only the owner's Retry or Go lifts it (needs you)
// not-received     its round never reached Evani.app's approval queue (needs you: Run again)
// ready-to-submit  its run ended and its round wasn't sent by itself (needs you: Submit is the rescue)
// waiting-for-parts it waits for the blocks it is built from (clears by itself once they have a version)
// failed           its step failed and is tried again by itself (automatic), until it blocks after the last try
// waiting          (only with include_waiting) any other wait: usage, offline, Evani.app, a claim, the queue, Hold all
export type AttentionState = 'blocked' | 'not-received' | 'ready-to-submit' | 'waiting-for-parts' | 'failed' | 'waiting'

export interface AttentionColumn {
  column: number
  id: string
  block: string
  state: AttentionState
  needs_you: boolean
  code: string
  step: string
  round: number
  reason: string
  fails?: number
  retry_at?: string
  until?: string
  stopped?: string
  touched?: string
  outcome?: { state: string; code: string; words: string; whys?: string[] }
  log: string[]
}
export interface AttentionArgs {
  log_lines?: number
  include_waiting?: boolean
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const numberOf = (id: string): number => Number(id.slice(id.lastIndexOf(':') + 1)) || 0

// Its rejection is the newest round's and not dismissed or expired: the tab shows it as one "Rejected" line in the Done log,
// never as Blocked or "needs you".
const rejectedNow = (c: AttentionColumnIn): boolean => {
  const r = c.rejected
  return !!r && typeof r === 'object' && !r.dismissed && !r.expired && !WORK_STEPS.includes(c.step)
}
const turnedDown = (c: AttentionColumnIn): boolean => {
  const r = c.rejected
  return !!r && typeof r === 'object' && Number(r.round) >= Number(c.n ?? 0)
}

// The column's attention state, or null when it is at work, finished, handed in or resting calmly.
export function attentionStateOf(c: AttentionColumnIn, includeWaiting = false): { state: AttentionState; needs_you: boolean; code: string; reason: string } | null {
  const step = str(c.step)
  const work = WORK_STEPS.includes(step)
  // A failed round's reason is its result line and its 5 Whys (the cause, what the automatic fixes met), when it has them.
  const failed = c.outcome && c.outcome.state === 'failed' && (c.outcome.round ?? null) === (c.round ?? null) ? c.outcome : null
  if (c.blocked) return { state: 'blocked', needs_you: true, code: str(c.blocked.code) || 'blocked', reason: failed ? [str(failed.words), ...(Array.isArray(failed.whys) ? failed.whys.map(str) : [])].filter(Boolean).join(' ') : str(c.blocked.words) || 'No reason was given' }
  if (c.wait && c.wait.reason === 'blocks' && !c.stop) return { state: 'waiting-for-parts', needs_you: false, code: 'wait:blocks', reason: str(c.wait.words) || 'Waiting for the blocks it is built from' }
  const fails = Number(c.tries?.fails ?? 0)
  if (fails > 0 && work && !c.stop) return { state: 'failed', needs_you: false, code: 'step-failed', reason: str(c.line) || `Its ${step} step failed ${fails} time${fails === 1 ? '' : 's'}; it is tried again by itself` }
  if (!c.stop && !c.wait && !work && !rejectedNow(c) && c.handin && c.handin.state === 'not-received')
    return { state: 'not-received', needs_you: true, code: 'not-received', reason: str(c.handin.words) || 'Not received by Evani.app' }
  if (!c.stop && !c.wait && !work && c.submit && c.submit.can === true && !rejectedNow(c) && !turnedDown(c) && (step === 'done' || Number(c.n ?? 0) > 0 || !!c.round))
    return { state: 'ready-to-submit', needs_you: true, code: 'unsent', reason: `Its run has ended, and its round wasn't sent by itself. ${str(c.submit.words)}`.trim() }
  if (includeWaiting && c.wait) return { state: 'waiting', needs_you: c.wait.reason === 'held', code: `wait:${c.wait.reason}`, reason: str(c.wait.words) || 'Waiting' }
  if (includeWaiting && c.stop && !work && step !== 'done') return { state: 'waiting', needs_you: true, code: 'stopped', reason: `Stopped${c.stop.why ? `: ${c.stop.why}` : ''}` }
  return null
}

// The read's answer: the columns needing attention, newest number last, each with its last `log_lines` log lines (from the
// events given, oldest first; a column with none there gets its own last line).
export function attentionView(columns: readonly AttentionColumnIn[], events: readonly AttentionEventIn[], args: AttentionArgs = {}): { counts: Record<string, number>; columns: AttentionColumn[] } {
  const want = Number.isInteger(args.log_lines) ? Math.max(0, Math.min(ATTENTION_LOG_MAX, args.log_lines as number)) : ATTENTION_LOG_LINES
  const byColumn = new Map<string, AttentionEventIn[]>()
  for (const e of events) {
    if (!e || typeof e.column !== 'string') continue
    const l = byColumn.get(e.column)
    if (l) l.push(e)
    else byColumn.set(e.column, [e])
  }
  const counts: Record<string, number> = { columns: columns.length, attention: 0, needs_you: 0, automatic: 0 }
  const out: AttentionColumn[] = []
  for (const c of [...columns].sort((a, b) => numberOf(a.column) - numberOf(b.column))) {
    const a = attentionStateOf(c, args.include_waiting === true)
    if (!a) continue
    counts.attention++
    counts[a.needs_you ? 'needs_you' : 'automatic']++
    counts[a.state] = (counts[a.state] ?? 0) + 1
    const evs = (byColumn.get(c.column) ?? []).slice(-want)
    const log = want === 0 ? [] : evs.length ? evs.map((e) => cut(`${e.at} ${e.type}: ${e.words}`, LINE_CHARS)) : c.line ? [cut(c.line, LINE_CHARS)] : []
    out.push({
      column: numberOf(c.column),
      id: c.column,
      block: c.block,
      state: a.state,
      needs_you: a.needs_you,
      code: a.code,
      step: str(c.step),
      round: Number(c.n ?? 0),
      reason: cut(a.reason, REASON_CHARS),
      ...(Number(c.tries?.fails ?? 0) > 0 ? { fails: Number(c.tries?.fails) } : {}),
      ...(c.tries?.retry_at ? { retry_at: c.tries.retry_at } : {}),
      ...(c.wait?.until ? { until: c.wait.until } : {}),
      ...(c.stop ? { stopped: cut(`${str(c.stop.by)}${c.stop.why ? `: ${c.stop.why}` : ''}`, LINE_CHARS) } : {}),
      ...(c.touched ? { touched: c.touched } : {}),
      ...(c.outcome && typeof c.outcome.state === 'string' ? { outcome: { state: c.outcome.state, code: str(c.outcome.code), words: cut(str(c.outcome.words), REASON_CHARS), ...(Array.isArray(c.outcome.whys) ? { whys: c.outcome.whys.map((x) => cut(str(x), LINE_CHARS)) } : {}) } } : {}),
      log
    })
  }
  return { counts, columns: out }
}
