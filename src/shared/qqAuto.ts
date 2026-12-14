// The shared QQ review's start, made robust (src/main/qqAutoReviewCore.ts): pure helpers for the
// stage runtime (src/main/promptStagesRuntimeCore.ts) and request_review (src/main/qqLoopControl.ts).

import type { AgentRun } from './types'
import type { PromptStageView } from './promptStages'

// After the first try: wait 1, then 5, then 15 minutes. QQ_AUTO_TRIES in all (the first and three
// retries) per work revision; then the review shows as blocked, with the last reason in plain words.
export const QQ_AUTO_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000] as const
export const QQ_AUTO_TRIES = QQ_AUTO_BACKOFF_MS.length + 1
// Only prompts whose tasks ended this recently start their review by themselves (older ones stay
// with the orchestrator's check and the help card), so an update never sets off a batch of old reviews.
export const QQ_AUTO_RECENT_MS = 24 * 3600_000
// Right after the last task ends the app is about to start the review itself: for this long the
// orchestrator isn't asked to get it going (threadOverview.ts deliveryBlocks skips it as retrying).
export const QQ_AUTO_GRACE_MS = 2 * 60_000

type Milestone = { type?: string; label?: string; state: string }

// The step of a plan that waits on the review: its type, or its words when a worker typed it as something else
// (report 0ad1b492: "Pass the shared review" stayed an open step of real work, so its own worker read as still
// running and its review was refused for that). Only words that can't mean anything else: not "review the code".
const REVIEW_STEP_WORDS = /\bshared review\b|\bqq ?(?:loop)? review\b|\brequest_review\b/i
export const isReviewStep = (m: { type?: string; label?: string }): boolean => m.type === 'review' || (m.type !== 'fix' && REVIEW_STEP_WORDS.test(m.label ?? ''))

// Explanatory only. Never infer consent from a plan label, a round limit or a worker's report.
// The review controller still decides whether a review is allowed and whether it has passed.
export interface RecoveryReview {
  status: string
  source: 'shared review (QQ) of its request' | 'worker review' | 'standalone task' | 'unconfirmed'
}

export function recoveryReview(run: AgentRun, runs: readonly AgentRun[], shared?: PromptStageView['qq']): RecoveryReview {
  if (run.qq && shared === 'passed' && run.qq.stage !== 'passed') return { status: run.qq.stage, source: 'worker review' }
  if (shared && shared !== 'off') return { status: shared, source: 'shared review (QQ) of its request' }
  if (run.qq) return { status: run.qq.stage, source: 'worker review' }
  const unknown: RecoveryReview = { status: 'unknown', source: 'unconfirmed' }
  if (run.qqTaskId) return unknown
  if (shared === 'off') return { status: 'off', source: 'shared review (QQ) of its request' }
  // A task of its own can have several workers, including a named task followed by a fresh
  // worker. A missing request lookup or incomplete history alone is never evidence of opt-out.
  const start = run.start
  if (!start?.root || !start.taskId || start.jobKey !== 'thread:' + start.root || start.request || run.submittedRequest !== null) return unknown
  const task = runs.filter(r => r.start?.taskId === start.taskId)
  if (!task.some(r => r.id === start.root && r.start?.by === 'own')) return unknown
  const ids = new Set(task.map(r => r.id))
  if (!ids.has(run.id) || task.some(r => r.start?.jobKey !== start.jobKey || r.submittedRequest !== null || r.start?.request ||
      r.qqTaskId || r.qq || (r.continues && !ids.has(r.continues)))) return unknown
  return { status: 'off', source: 'standalone task' }
}

// Old help cards keep the worker's original explanation. Offer an explicit retry of just the
// next open step, only where that step is the one waiting for an unrequested QQloop verdict.
export function retryableReviewStep(run: AgentRun, runs: readonly AgentRun[]): number | undefined {
  const card = run.recovery?.card
  if (!run.endedAt || run.archived || run.paused || run.closing || run.end?.kind !== 'failed' ||
      run.end.failure !== 'blocked' || run.end.phase !== 'gaveUp' || run.recovery?.state !== 'escalated' ||
      card?.action !== 'reply' || card.waitsOn || card.askId) return
  const steps = run.plan?.milestones ?? []
  const i = steps.findIndex(m => m.state !== 'done' && m.state !== 'skipped')
  const step = steps[i]
  if (step?.state !== 'blocked' || !isReviewStep(step) || !/\b(?:qqloop|request_review)\b/i.test(step.why ?? '')) return
  if (recoveryReview(run, runs).status === 'off') return i + 1
}

// A task's plan with its own QQ review step (the last review-type step) and the open steps after it
// that only follow up the review (fixing what it returns, the final report or release) left out, when
// `waive` is set: the shared review of its prompt stands in for them, and it can't start until the
// task's delivery counts. Every other open or blocked step still counts: one before the review, and a
// build, test, research or plan step (or one of no known type) after it, so an early review step
// never waives real work still to do. The plan is returned unchanged when nothing is left out.
const FOLLOW_UP = new Set(['review', 'fix', 'release', 'other'])
export function qqPlanOf<P extends { milestones: Milestone[] }>(plan: P | undefined, waive: boolean): P | undefined {
  if (!plan || !waive) return plan
  let at = -1
  plan.milestones.forEach((m, i) => { if (isReviewStep(m)) at = i })
  if (at < 0) return plan
  const open = (m: Milestone) => m.state === 'todo' || m.state === 'active' || m.state === 'blocked'
  const milestones = plan.milestones.filter((m, i) => !open(m) || (i !== at && (i < at || !FOLLOW_UP.has(m.type ?? ''))))
  return milestones.length === plan.milestones.length ? plan : { ...plan, milestones }
}

// A check command as the same check, whatever runs it: env settings and a cd in front, the run-low
// wrapper, `2>&1`, and a pipe into tail/head/Select-Object that only trims its output. A pipe through
// a filter (grep, Select-String, findstr, sed, awk) stays part of the key: it can hide the failing
// lines, so a filtered rerun that "passes" is another check and never clears the unfiltered failure.
export function checkKey(command: string): string {
  return command
    .replace(/node\s+(?:"[^"]*run-low\.mjs"|'[^']*run-low\.mjs'|\S*run-low\.mjs)\s+/gi, '')
    .replace(/\s*2>&1/g, '')
    .replace(/\s*\|\s*(?:tail|head|Select-Object|Out-String|more)\b[^|;&]*/gi, '')
    .replace(/^(?:\s*(?:\$env:\w+\s*=\s*(?:'[^']*'|"[^"]*"|[^\s;]+)|[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|[^\s;]+)|cd\s+(?:"[^"]*"|'[^']*'|[^\s;&]+))\s*(?:;|&&)?\s*)+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

// The checks since the last change, latest decides: a failure that a later run of the same check
// passed (a flaky test, a fix outside the files) no longer blocks. A failure with no later pass stays.
export function latestChecks<C extends { command: string; ok: boolean }>(checks: C[]): C[] {
  return checks.filter((c, i) => c.ok || !checks.slice(i + 1).some((l) => l.ok && checkKey(l.command) === checkKey(c.command)))
}

// A command sent to the background reports back later in the worker's transcript, as a
// <task-notification> naming its tool-use id, status, exit code and output file.
export interface BackgroundResult {
  toolUseId: string
  status: string
  exitCode?: number
  outputFile?: string
}

function stringsIn(v: unknown, out: string[], depth = 0): void {
  if (depth > 8 || out.length > 50) return
  if (typeof v === 'string') { if (v.includes('<task-notification>')) out.push(v); return }
  if (Array.isArray(v)) { for (const x of v) stringsIn(x, out, depth + 1); return }
  if (v && typeof v === 'object') for (const x of Object.values(v)) stringsIn(x, out, depth + 1)
}

/** The <task-notification> blocks in a piece of text (a turn Claude Code gave the session), by the tool call that started each. */
export function notificationsIn(text: string, out = new Map<string, BackgroundResult>()): Map<string, BackgroundResult> {
  for (const block of text.match(/<task-notification>[\s\S]*?<\/task-notification>/g) ?? []) {
    const tag = (name: string) => block.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1]?.trim()
    const toolUseId = tag('tool-use-id'), status = tag('status')
    if (!toolUseId || !status) continue
    const code = block.match(/\(exit code (-?\d+)\)/)
    const outputFile = tag('output-file')
    out.set(toolUseId, { toolUseId, status, ...(code ? { exitCode: Number(code[1]) } : {}), ...(outputFile ? { outputFile } : {}) })
  }
  return out
}

export function backgroundResults(jsonl: string): Map<string, BackgroundResult> {
  const out = new Map<string, BackgroundResult>()
  for (const line of jsonl.split('\n')) {
    if (!line.includes('<task-notification>')) continue
    let e: unknown
    try { e = JSON.parse(line) } catch { continue }
    const texts: string[] = []
    stringsIn(e, texts)
    for (const text of texts) notificationsIn(text, out)
  }
  return out
}

// A background check's outcome: finished with exit code 0 and nothing in its output that reads as
// a failure. Still running (no notification yet): undefined.
export function backgroundOk(r: BackgroundResult | undefined, output: string, failRe: RegExp): boolean | undefined {
  if (!r) return undefined
  if (r.status !== 'completed') return false
  if (r.exitCode !== undefined && r.exitCode !== 0) return false
  return !failRe.test(output)
}

const clip = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

// Why a try couldn't start or finish, in plain words for the help card (the review's or stage's own
// words, which are short sentences; the first one or two lines).
export function qqAutoReason(text: string): string {
  const lines = String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean)
  const known: [RegExp, string][] = [
    [/^Child (\S+) is (running|paused)\.$/, 'a task is still $2'],
    [/^Child (\S+) is (blocked|failed|cancelled)\.$/, 'a task of it $2 before delivering (restart it, or archive it if it is no longer needed)'],
    [/^Child (\S+) has failing checks\.$/, "a task's checks are failing"],
    [/^Child (\S+) has no delivery report\.$/, 'a task finished without its report'],
    [/^Child (\S+) is missing\.$/, 'a task of this request is missing'],
    [/^Child launches are still pending\.$/, 'a task is still being started'],
    [/^Parent dispatch is (\w+)\.$/, 'the orchestrator is still handing out its tasks'],
    [/^The parent concept is not approved\.$/, 'its concept is not approved yet'],
    [/^The parent research choice is pending\.$/, 'its research choice is still open'],
    [/^The existing parent round cap has been reached\.$/, 'it already used all its review rounds']
  ]
  for (const l of lines) for (const [re, plain] of known) if (re.test(l)) return l.replace(re, plain)
  return clip(lines.slice(0, 2).join(' '), 200) || 'the review did not start'
}
