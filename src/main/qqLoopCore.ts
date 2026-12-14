// QQloop's loop (docs/qqloop.md) as plain logic with its world injected, so it is tested with
// a fake reviewer (tests/qqLoop.test.mjs): the reply schema (zod) and its parsing, the
// request_review tool's input, the read-only reviewer's session options, a reviewer session
// that answers one turn at a time, and the controller that runs each builder's loop:
//
//   request      the builder's request_review call: gather, ask the reviewer, read its reply,
//                move the loop on (src/shared/qqLoop.ts) and give the builder its result.
//                Never hangs: an error, a timeout, a pause or a stop returns at once, and no call
//                waits past QQ_CALL_LIMIT_MS (then "still running": the next call waits for the same review).
//   stopGate     the builder tries to end its run: sent back once to ask for a review
//   builderEnded its run ended: finished (what's left goes to Next steps), stopped, died
//                (a seeded fix run carries it on: seedFor) or handed over
//   setRounds    the − / + on the thread's QQloop stage
//
// The real world (the Agent SDK, Threads, Next steps, cards): src/main/qqLoop.ts,
// qqReviewer.ts and qqLoopControl.ts.

import { QQ_SUMMARY_ASK, qqVisualReviewerSystem } from '../shared/bible/stages' // words: the Evani Bible
import path from 'node:path'
import { z } from 'zod'
import {
  QQ_JSON_REQUEST,
  QQ_LABEL,
  QQ_OFF_TEXT,
  QQ_MAX_ISSUES,
  QQ_TOOL,
  QQ_TOOL_DESCRIPTION,
  QQ_UPDATE_PAUSE_WHY,
  qqApply,
  qqClosedText,
  qqCoverageGap,
  qqCoverageRequest,
  qqEnd,
  qqFinal,
  qqFixing,
  qqIsRecheck,
  qqMayEnd,
  qqNew,
  qqProfileOf,
  qqReviewBrief,
  qqReviewerSystem,
  qqReviewing,
  qqRoundsOf,
  qqSeed,
  qqSetCap,
  qqSkip,
  qqStopReason,
  qqStopped,
  qqSubmit,
  qqToolText,
  qqUnreviewed,
  type QQInputs,
  type QQIssue,
  type QQMark,
  type QQOutcome,
  type QQProfile,
  type QQReply,
  type QQRequest,
  type QQState
} from '../shared/qqLoop'
import type { ChatEffort, Effort } from '../shared/types'
import type { WorkerModel } from '../shared/workers'
import { isQQNoReviewer, qqQuotaFailure, type QQAllFull, type QQOffer, type QQRecommendation } from '../shared/qqReviewerRoute'
import { qqFirstKind, type QQReviewKind, type QQReviews } from '../shared/qqReviewKinds'
import { qqHasLookFiles, qqModeKeptLine, qqModeLine, qqModeOf, qqModeUpgrade, qqNegotiate, qqReviewerReading, type QQMode, type QQModeDecision } from '../shared/qqMode'
import { qqReadOnlyTask } from './qqFixRouteCore'
import {
  QQ_VISUAL_CONFIRM_ON,
  QQ_VISUAL_PICTURES_PER_LOOK,
  qqAndNowVisual,
  qqHasReference,
  qqMergeUpgradeBriefs,
  qqWithoutUpgradeBrief,
  qqVisualAccepted,
  qqVisualApply,
  qqVisualBrief,
  qqVisualCleanFindings,
  qqVisualNoPacket,
  qqBackupLine,
  qqVisualGatherFailed,
  qqVisualNotRun,
  qqVisualState,
  type QQPacketResult,
  type QQPicture,
  type QQReviewCard,
  type QQUpgradeBrief,
  type QQVisualFinding,
  type QQVisualView
} from '../shared/qqVisual'
import { qqGroupViewNames, qqMatchViews, qqWantedViews, type QQWantedView } from '../shared/qqVisualViews'
import type { QQChangeAsk } from '../shared/qqChangeCard'
import type { QQCaptureHelp } from '../shared/qqCaptureHelp'
import { QQ_REVIEWER_HELP_TRIES, QQ_REVIEWER_RUN_TRIES, QQ_REVIEWER_USAGE_MOVES, qqReviewerHelpResult, qqReviewerRetryPause, qqReviewerRunFailure, type QQReviewerHelp } from '../shared/qqReviewerRetry'
import { qqEarlierRound } from './qqVisualPacketCore'
import type { BackupResult } from './qqBackupCaptureCore'
import { qqSheetsLine } from '../shared/qqVisualSheet'
import { reviewReplyText, reviewResultFinal, reviewSecondLookText, reviewerName, type ReviewPicture, type ReviewRecord } from '../shared/reviewRounds'
import { qqVisualOffText } from './qqReviewCardCore'
import { QQ_VISUAL_JSON_REQUEST, parseVisualConfirm, parseVisualReply, qqFindingsWithPictures, qqMatchReviewedViews, qqVisualConfirmBrief, qqVisualMissingRequest } from './qqVisualCore'
import { builderTimingNote, reviewerTimingNote, type StepTime } from '../shared/workHabits'
import { QQ_STANDIN_MAX, qqActiveStandIn, qqNewStandIn, qqStandInCallAgainText, qqStandInNotice, qqStandInResultLine, type QQStandIn, type QQStandInCandidate } from '../shared/qqReviewerSwitch'
import type { QQReviewerPick } from '../shared/qqReviewKinds'
import {
  QQ_SCOPE_MAX,
  qqMergeBrief,
  qqMergeReply,
  qqNeedsBatch,
  qqPartFailedWhy,
  qqPartNote,
  qqPartRequest,
  qqPlanParts,
  type QQFileSize,
  type QQPart,
  type QQPartResult
} from '../shared/qqBatch'

export const QQ_TIMEOUT_MS = 15 * 60_000 // a review that takes longer is skipped
export const QQ_COLLECT_MS = 2 * 60_000 // gathering the reviewer's inputs
export const QQ_POLL_MS = 1000 // how often a waiting call looks for Pause and Stop
export const QQ_PROGRESS_MS = 20_000 // a keepalive for the waiting call
// The longest one request_review call waits. Each reviewer call is bounded (QQ_TIMEOUT_MS), but a review
// split into parts gives every part, its retry and the combined pass their own bound, so their sum had
// none: a combined review of five tasks held one worker's call for over three hours (TopGun Tom,
// 2026-10-30). Past this the call returns "still running" (never a pass); the review carries on, and
// the builder's next call waits for that same review instead of starting another.
export const QQ_CALL_LIMIT_MS = 30 * 60_000
// A review waiting for a reviewer with room (never skipped) looks again this often, for up to a week.
export const QQ_OUTSIDE_WAIT_MS = 15_000
// The call that asked for the review was cut off before it finished (not a failure of the reviewer, nor the owner's call).
export const QQ_CUT_OFF_WHY = 'the review call was cut off before it finished (its turn was interrupted)'
export const QQ_WAIT_FOR_REVIEWER_MS = 7 * 24 * 60 * 60_000
// A part refused for an account's limit goes to another account this many times at most, none counted as a failed try.
export const QQ_ACCOUNT_MOVES = 4
const QQ_NO_USAGE_WHY = 'No reviewer could complete this review with the available usage.'
// A reviewer turn refused for its account's limit (a live refusal, or the replacements that ran out of usage).
export const qqAccountLimitWhy = (why: string): boolean => qqQuotaFailure(why) || why.includes(QQ_NO_USAGE_WHY)
// A waiting call's look that throws (its saved review state can't be read) this many times in a row
// ends the wait as not reviewed; fewer, and it carries on.
export const QQ_UNREADABLE_POLLS = 3
export const QQ_UNREADABLE_WHY = "this review's saved state couldn't be read, so the work has not passed review"
export const QQ_UNREADABLE_TEXT = "This review couldn't read its saved state, so nothing was reviewed and the work has not passed review. It is held at the review step: ask for the review again."

// ---- The reply (one schema for every profile) ----

const clipped = (max: number) => z.string().transform((s) => (s.length <= max ? s.trim() : `${s.slice(0, max - 1).trimEnd()}…`))

// A gap line is optional and never fails the reply: missing, null, empty or not a string is simply left out.
const gapLine = (max: number) =>
  z
    .unknown()
    .optional()
    .transform((v) => {
      const t = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : ''
      return t ? (t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`) : undefined
    })

const askObj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const askLine = (v: unknown, max: number): string | undefined => gapLine(max).parse(v)
const changeAsk = z
  .unknown()
  .optional()
  .transform((v): QQChangeAsk | undefined => {
    const a = askObj(v)
    const items = (Array.isArray(a.items) ? a.items : [])
      .map((x) => ({ before: askLine(askObj(x).before, 200), after: askLine(askObj(x).after, 200) }))
      .filter((x): x is { before: string | undefined; after: string } => !!x.after)
      .slice(0, 12)
      .map((x) => (x.before ? { before: x.before, after: x.after } : { after: x.after }))
    const p = askObj(a.pass_on)
    const pass = { what: askLine(p.what, 120), to: askLine(p.to, 80) }
    const out: QQChangeAsk = {
      ...(askLine(a.thing, 80) ? { thing: askLine(a.thing, 80) } : {}),
      ...(askLine(a.before, 240) ? { before: askLine(a.before, 240) } : {}),
      ...(askLine(a.after, 240) ? { after: askLine(a.after, 240) } : {}),
      ...(items.length ? { items } : {}),
      ...(pass.what && pass.to ? { pass_on: { what: pass.what, to: pass.to } } : {})
    }
    return Object.keys(out).length ? out : undefined
  })

export const qqIssueSchema = z
  .object({
    id: z.union([z.string(), z.number()]).transform((v) => String(v).slice(0, 20) || 'Q'),
    severity: z.enum(['blocker', 'major', 'minor']),
    area: clipped(200),
    problem: z.string().min(1).pipe(clipped(600)),
    expected: clipped(600),
    verify: clipped(400),
    expectation: gapLine(200),
    delivered: gapLine(240),
    gap: gapLine(200),
    evidence: gapLine(240),
    needs_user: z.boolean().optional(),
    user_reason: clipped(300).optional(),
    // The change itself, for the owner's card (qqChangeCard.ts). Lenient: a bad or missing part is simply left out.
    ask: changeAsk
  })
  // Fields the reviewer left out stay out (an older reply parses to exactly what it did before).
  .transform((issue) => Object.fromEntries(Object.entries(issue).filter(([, v]) => v !== undefined)) as typeof issue)

export const qqReplySchema = z.object({
  verdict: z.enum(['pass', 'fix_needed']),
  issues: z.array(qqIssueSchema),
  aspects: z.array(z.object({ name: clipped(80), reviewed: z.boolean() })).max(40).optional(),
  full_round: z.boolean().optional(),
  summary: clipped(400).optional()
})

export type ParsedReply = { ok: true; reply: QQReply } | { ok: false; error: string }

// The reviewer's reply text: JSON, possibly in a code fence or with a line around it.
export function parseQQReply(text: string): ParsedReply {
  const raw = String(text ?? '').trim()
  if (!raw) return { ok: false, error: 'the reply was empty' }
  const fenced = /```(?:json)?\s*\n?([\s\S]*?)```/i.exec(raw)?.[1]
  const candidates = [fenced, raw, raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)].filter((c): c is string => !!c && c.trim().startsWith('{'))
  let lastError = 'the reply was not JSON'
  for (const c of candidates) {
    let json: unknown
    try {
      json = JSON.parse(c)
    } catch {
      continue
    }
    const r = qqReplySchema.safeParse(json)
    if (r.success) {
      const reply = r.data as QQReply
      return { ok: true, reply: { ...reply, issues: reply.issues.slice(0, QQ_MAX_ISSUES) } }
    }
    const first = r.error.issues[0]
    lastError = `the reply didn't fit the shape (${first ? `${first.path.join('.') || 'reply'}: ${first.message}` : 'invalid'})`
  }
  return { ok: false, error: lastError }
}

// ---- The tool's input ----

// No small cap: a scope over one reviewer call's limit is reviewed in parts (src/shared/qqBatch.ts),
// never refused for its size.
const list = (what: string) => z.array(z.string()).max(QQ_SCOPE_MAX).optional().describe(what)

export const requestReviewShape = {
  summary: z.string().describe('One paragraph: what you meant to do, and what you did.'),
  scope: z
    .object({
      areas: list('Areas of the work, in a few words each'),
      files: list('Files you changed or that the review should look at (full paths)'),
      aspects: list('Every aspect of the work the review must cover (for a game: controls, camera, visuals, audio, menus, HUD, performance, win and lose...)'),
      urls: list('Page addresses to look at (http://localhost:PORT/...)'),
      captures: list('Screenshot, render or capture files (full paths)')
    })
    .describe('What is under review'),
  partial: z.boolean().describe('true: an early look at part of the work (never counts toward the round cap)'),
  mode: z
    .enum(['code', 'visual', 'both'])
    .optional()
    .describe('Which QQloop checks this work needs: "code" for a code-only change; "visual" for pictures, renders, animation, 3D models, textures or how a screen looks; "both" when it changed both. The reviewer agrees them with you; if you disagree, both run; the owner\'s choice on the card wins.'),
  mode_reason: z.string().optional().describe('One short plain reason for mode')
}

export const QQ_TOOL_INFO = { name: QQ_TOOL, description: QQ_TOOL_DESCRIPTION } as const

// Whatever the tool got, as a request (the schema already checked it; this never throws).
export function qqRequestOf(args: unknown): QQRequest {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, any>
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x: string) => x.trim()).slice(0, QQ_SCOPE_MAX) : undefined)
  const s = (a.scope && typeof a.scope === 'object' ? a.scope : {}) as Record<string, unknown>
  const scope = Object.fromEntries(
    (['areas', 'files', 'aspects', 'urls', 'captures'] as const).map((k) => [k, strs(s[k])]).filter(([, v]) => v && (v as string[]).length)
  )
  const mode = qqModeOf(a.mode)
  const why = mode && typeof a.mode_reason === 'string' ? a.mode_reason.replace(/\s+/g, ' ').trim().slice(0, 300) : ''
  return { summary: String(a.summary ?? '').trim(), scope, partial: a.partial === true, ...(mode ? { mode } : {}), ...(why ? { modeReason: why } : {}) }
}

// QQloop's checks for this review (QQ-13, src/shared/qqMode.ts): decided once per loop, at its first review, from the
// owner's choice, a task saved with its own ticks, or the helper's view and the reviewer's reading of the task and the
// files it changed (both run when they disagree). A later review can only add visual review to code review.
// `reviews`: the task's reviews with only the agreed checks on; `changed`: tell the helper and the thread.
export function qqChecksOf(existing: QQState | undefined, b: Pick<QQBuilder, 'reviews' | 'original' | 'task' | 'files'>, req: QQRequest, now: number): { decision?: QQModeDecision; changed: boolean; reviews?: QQReviews } {
  const r = b.reviews
  if (!r) return { changed: false }
  const files = [...(b.files ?? []), ...(req.scope.files ?? [])]
  const reading = qqReviewerReading({ original: r.original ?? b.original, title: b.task, summary: req.summary, ...(r.visualTopic ? { visualTopic: true } : {}), files })
  // Nothing of it can be looked at (2026-11-10, a read-only "Visual review of ..." helper was asked for pictures): a task
  // whose brief is for looking at work (qqReadOnlyTask), with no picture, model, video, style or screen among what it
  // changed or handed in, and no captures or page to open. Visual review doesn't apply to it, so no pictures are asked
  // for and no card can come of it: code review only, whoever chose the checks. One that handed in captures keeps it.
  const nothingToSee = qqReadOnlyTask(b.task) && !req.scope.captures?.length && !req.scope.urls?.length && !qqHasLookFiles(files)
  const helper = req.mode ? { mode: req.mode, ...(req.modeReason ? { why: req.modeReason } : {}) } : undefined
  // Reviews built by hand, with neither `negotiate` nor `fixed` (an older caller): their ticks are the saved checks.
  const ticked: QQMode = r.code && r.visual ? 'both' : r.visual ? 'visual' : 'code'
  const fixed = r.fixed?.by === 'owner' ? { owner: r.fixed.mode } : r.fixed?.by === 'saved' ? { saved: r.fixed.mode } : r.negotiate ? {} : { saved: ticked }
  const fresh = qqNegotiate({ ...fixed, ...(helper ? { helper } : {}), reviewer: reading, visualReady: !!r.visual, now })
  const prev = existing?.mode
  const up = prev && existing?.kind !== 'visual' ? qqModeUpgrade(prev, fresh) : undefined
  const agreed = up ?? prev ?? fresh
  const decision: QQModeDecision = nothingToSee && agreed.mode !== 'code' ? { ...agreed, mode: 'code', why: `${agreed.why}; but this task only looks at work and made nothing to look at, so code review only` } : agreed
  const { visual, ...rest } = r
  const reviews: QQReviews = { ...rest, code: decision.mode !== 'visual', ...(visual && decision.mode !== 'code' ? { visual } : {}) }
  return { decision, changed: !prev || !!up, reviews }
}

// ---- The reviewer: read-only by allowlist ----

export const QQ_REVIEWER_TOOLS = ['Read', 'Grep', 'Glob'] as const

// Claude Code's built-in tools: every one but the allowlist is switched off for the reviewer.
const BUILT_IN = [
  'Bash', 'PowerShell', 'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch', 'Agent', 'Task',
  'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TaskStop', 'TaskOutput', 'Skill', 'AskUserQuestion', 'ToolSearch', 'KillShell',
  'BashOutput', 'ExitPlanMode', 'EnterPlanMode', 'SlashCommand', 'SendMessage', 'Monitor', 'EnterWorktree', 'ExitWorktree', 'CronCreate', 'CronDelete', 'CronList'
]
export const QQ_REVIEWER_DENIED = BUILT_IN.filter((t) => !(QQ_REVIEWER_TOOLS as readonly string[]).includes(t))

export const reviewerToolAllowed = (name: unknown): boolean => (QQ_REVIEWER_TOOLS as readonly string[]).includes(String(name ?? ''))

const REVIEWER_DENY = `The ${QQ_LABEL} reviewer only reads (Read, Grep, Glob). Reply with your review as JSON.`

// The reviewer session's options (no Electron here: qqReviewer.ts adds the account, env and owner).
// `gate`: asked first on every step (Restart & update's pausing refusal, pauseGateCore.ts preTool): {} to go on.
export function reviewerOptions(o: { cwd: string; model: string; effort?: string; system: string; env?: Record<string, string>; abort?: AbortController; claudePath?: string; gate?: () => object }): Record<string, unknown> {
  return {
    cwd: o.cwd,
    model: o.model,
    ...(o.effort ? { effort: o.effort } : {}),
    systemPrompt: o.system,
    tools: [...QQ_REVIEWER_TOOLS],
    allowedTools: [...QQ_REVIEWER_TOOLS],
    disallowedTools: [...QQ_REVIEWER_DENIED],
    canUseTool: async (name: string, input: Record<string, unknown>) =>
      reviewerToolAllowed(name) ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: REVIEWER_DENY },
    hooks: {
      PreToolUse: [
        {
          hooks: [
            async (input: any) => {
              // Evani.App is pausing to update: refused at this step, so the reviewer ends its turn here.
              const paused = o.gate?.()
              if (paused && Object.keys(paused).length) return paused
              return reviewerToolAllowed(input?.tool_name) ? {} : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: REVIEWER_DENY } }
            }
          ]
        }
      ]
    },
    // No MCP servers, no user or project settings, no skills, no plugins, no Chrome: only what's above.
    mcpServers: {},
    strictMcpConfig: true,
    settingSources: [],
    // Claude Code never compacts this long-lived session on its own while it is idle (idleCompaction, 2.1.302).
    settings: { idleCompaction: false, switchModelsOnFlag: false }, // no silent switch to a model you turned off after a safety-check stop
    skills: [],
    extraArgs: { 'no-chrome': null },
    permissionMode: 'default',
    persistSession: false,
    maxTurns: 60,
    ...(o.env ? { env: { ...o.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } } : {}),
    ...(o.abort ? { abortController: o.abort } : {}),
    ...(o.claudePath ? { pathToClaudeCodeExecutable: o.claudePath } : {})
  }
}

// The Visual reviewer's options: no tools at all, and an empty folder. It reads what is in its turn and nothing else,
// so "your code won't be sent" is true because it can't be, not because it was asked not to look.
export function visualReviewerOptions(o: Parameters<typeof reviewerOptions>[0]): Record<string, unknown> {
  const deny = 'QQloop visual review has no tools. Reply with your review as JSON.'
  return {
    ...reviewerOptions(o),
    tools: [],
    allowedTools: [],
    disallowedTools: [...BUILT_IN],
    canUseTool: async () => ({ behavior: 'deny', message: deny }),
    hooks: { PreToolUse: [{ hooks: [async () => { const paused = o.gate?.(); return paused && Object.keys(paused).length ? paused : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: deny } } }] }] },
    maxTurns: 3
  }
}

// ---- A session that answers one turn at a time (a streaming prompt) ----

export interface QQSession {
  // pictures: what this turn may carry. A reviewer that reads files by itself (Claude's Code review) leaves them
  // to its Read; one that can't (OpenAI's, a Visual reviewer) gets them attached.
  ask(text: string, signal?: AbortSignal, pictures?: readonly QQPicture[]): Promise<string>
  close(): void
  readonly closed: boolean
}

type TurnContent = string | readonly unknown[]
type UserMessage = { type: 'user'; message: { role: 'user'; content: TurnContent }; parent_tool_use_id: null; session_id: string }

class Turns implements AsyncIterable<UserMessage> {
  private queue: UserMessage[] = []
  private wake: ((r: IteratorResult<UserMessage>) => void) | null = null
  private done = false
  push(content: TurnContent): void {
    const m: UserMessage = { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: '' }
    if (this.wake) {
      this.wake({ value: m, done: false })
      this.wake = null
    } else this.queue.push(m)
  }
  close(): void {
    this.done = true
    this.wake?.({ value: undefined, done: true })
    this.wake = null
  }
  [Symbol.asyncIterator](): AsyncIterator<UserMessage> {
    return {
      next: () => {
        if (this.queue.length) return Promise.resolve({ value: this.queue.shift()!, done: false })
        if (this.done) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => (this.wake = resolve))
      }
    }
  }
}

// `start` runs the model on the turns (the SDK's query with a streaming prompt); each ask
// resolves with that turn's result text. `stop` ends the model's process.
// `content`: how a turn with pictures is put together (unset: pictures are left out, the words go as they are).
export function turnSession(start: (turns: AsyncIterable<UserMessage>) => AsyncIterable<any>, stop: () => void, onMessage?: (m: any) => void, content?: (text: string, pictures: readonly QQPicture[]) => TurnContent): QQSession {
  type Pending = { resolve: (t: string) => void; reject: (e: Error) => void }
  const turns = new Turns()
  let pending = null as Pending | null
  let closed = false
  let lastText = ''
  const fail = (e: Error) => {
    const p = pending as Pending | null
    pending = null
    p?.reject(e)
  }
  void (async () => {
    try {
      for await (const m of start(turns)) {
        onMessage?.(m)
        if (m?.type === 'assistant') {
          const text = (m.message?.content ?? []).flatMap((c: any) => (c?.type === 'text' ? [c.text] : [])).join('')
          if (text.trim()) lastText = text
        } else if (m?.type === 'result') {
          const p = pending as Pending | null
          pending = null
          if (!p) continue
          if (m.subtype === 'success' && !m.is_error) p.resolve(String(m.result || lastText))
          else p.reject(new Error((Array.isArray(m.errors) && m.errors.join('; ')) || (typeof m.result === 'string' && m.result) || String(m.subtype || 'error').replace(/_/g, ' ')))
          lastText = ''
        }
      }
      fail(new Error('the reviewer session ended'))
    } catch (e) {
      fail(e instanceof Error ? e : new Error(String(e)))
    } finally {
      closed = true
    }
  })()
  const session: QQSession = {
    ask(text, signal, pictures) {
      if (closed) return Promise.reject(new Error('the reviewer session has ended'))
      if (pending) return Promise.reject(new Error('the reviewer is still answering'))
      return new Promise<string>((resolve, reject) => {
        pending = { resolve, reject }
        signal?.addEventListener('abort', () => fail(new Error('stopped')), { once: true })
        try {
          turns.push(content && pictures?.length ? content(text, pictures) : text)
        } catch (e) {
          fail(e instanceof Error ? e : new Error(String(e)))
        }
      })
    },
    close() {
      if (closed) return
      closed = true
      turns.close()
      fail(new Error('the reviewer session was closed'))
      try {
        stop()
      } catch {
        // Already gone.
      }
    },
    get closed() {
      return closed
    }
  }
  return session
}

// ---- The edit guard: what is under review isn't changed meanwhile ----

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const normPath = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

export function qqEditBlocked(scope: readonly string[], tool: string, input: unknown, cwd: string): boolean {
  if (!scope.length || !EDIT_TOOLS.has(tool)) return false
  const i = (input ?? {}) as Record<string, unknown>
  const file = String(i.file_path ?? i.notebook_path ?? '')
  if (!file) return false
  const full = normPath(path.resolve(cwd, file))
  return scope.some((s) => {
    const f = normPath(path.isAbsolute(s) ? s : path.resolve(cwd, s))
    return f === full
  })
}

export const QQ_EDIT_DENY = `${QQ_LABEL}: that file is under review right now. Work on something else until the review is back, then fix what it finds.`

// ---- The controller ----

export interface QQBuilder {
  account?: string
  recommendation?: QQRecommendation
  defaultCap?: number
  model?: WorkerModel
  effort?: ChatEffort
  task?: string
  files: string[] // what it changed so far (full paths)
  original?: string // the user's own words, when known
  briefCap?: number | null // "QQloop rounds: N" in its brief
  mark?: QQMark // where its plan bar stands now (the review icon)
  raised?: boolean // the prompt engineer's QQloop tick raised the bar
  cwd: string
  // The QQ reviews this task has (src/shared/qqReviewKinds.ts). Unset: Code review alone on Automatic, as ever.
  reviews?: QQReviews
  reviewKind?: QQReviewKind // which of them this reviewer is for (the controller says, when it asks for one)
  engine?: 'claude' | 'codex' // the maker of the builder's own model
  builderRun?: string // a shared review's builder is its request: the worker run behind it
}

export interface QQReviewerSpec {
  engine?: 'claude' | 'codex'
  account?: string
  model: string
  effort?: string
  label: string // "Sonnet 5.5 · high"
  picked?: boolean // the owner's own choice: if it can't run, a card, never another reviewer in its place
  moved?: string // the owner's pick carries on on another Claude account of the bundle (QQ-07): the one line saying why
}

export type QQRunState = 'running' | 'paused' | 'stopped'

export type QQReviewerCard = QQReviewCard

export interface QQDeps {
  // Trusted task identity, or undefined. Mandatory and fail-closed.
  consent(projectId: string, builderId: string): string | undefined
  load(projectId: string, builderId: string): QQState | undefined
  save(projectId: string, builderId: string, state: QQState): void
  builder(projectId: string, builderId: string): QQBuilder
  settingsCap(): number
  // `ctx.sub` is the review (submission) asking: an owner's Yes to use OpenAI covers that review only.
  // A QQNoReviewer throw (no allowed reviewer has room) makes the review WAIT, never skip or pass.
  reviewer(projectId: string, builder: QQBuilder, profile: QQProfile, ctx?: { sub: number; builderId: string }): QQReviewerSpec | Promise<QQReviewerSpec>
  // Asks the owner once about an OpenAI reviewer (a plain Yes/No card) and says where that stands.
  outsideOffer?(projectId: string, builderId: string, sub: number, offer: QQOffer): 'asked' | 'declined'
  reviewerFailed?(spec: QQReviewerSpec, why: string): boolean
  open(o: { projectId: string; builderId: string; profile: QQProfile; spec: QQReviewerSpec; system: string; cwd: string; visual?: boolean }): QQSession
  // part: which part of a review split by size (src/shared/qqBatch.ts); unset for a single-call review.
  collect(o: { projectId: string; builderId: string; request: QQRequest; submission: number; builder: QQBuilder; part?: number }): Promise<QQInputs>
  // Visual review's pictures and numbers, checked and copied into the round's folder (qqVisualPacketCore.ts).
  // `shared`: a request's shared review (promptStageReviewCore.ts): the run holding the work's own packets count too.
  packet?(o: { projectId: string; builderId: string; request: QQRequest; submission: number; builder: QQBuilder; shared?: boolean; expected?: QQWantedView[] }): Promise<QQPacketResult> | QQPacketResult
  // Is last round's picture still on disk? A round folder can be swept between rounds; a missing one is left out
  // of the comparison instead of failing the reviewer (ENOENT, 2026-11-06). Absent: every picture counts.
  pictureExists?(file: string): boolean
  // A fixed view of an earlier round that is in no form this round: Evani.App takes a fresh screenshot of its page at
  // its width itself (hidden, muted), kept in the round's folder. Absent: the helper is asked for it instead.
  recapture?(o: { projectId: string; builderId: string; submission: number; name: string; url: string; width: number }): Promise<{ ok: true; file: string } | { ok: false; why: string }>
  // The helper's pictures are missing or refused: Evani.App takes pictures of the work itself first (QQ-17,
  // qqBackupCaptureCore.ts: the project's own capture command, its hidden browser on the pages, stills from a video).
  // Absent: no backup, the helper is asked as before.
  backupCapture?(o: { projectId: string; builderId: string; request: QQRequest; submission: number; builder: QQBuilder; why: string }): Promise<BackupResult> | BackupResult
  // A card for the owner: Visual review stopped and it's theirs to decide, or the reviewer they chose can't run.
  toCard?(projectId: string, builderId: string, card: QQReviewerCard): void
  // Visual review still has no usable pictures after Evani.App's own asks: the orchestrator is asked for help with them
  // (QQ-15, src/shared/qqCaptureHelp.ts), never the owner first. Absent: nothing is sent (the review stays unpassed).
  toHelp?(projectId: string, builderId: string, help: QQCaptureHelp): void
  // The reviewer the owner chose failed to run, and Evani.App's own retries of it ran out: the orchestrator is asked to sort
  // it out (QQ-16, src/shared/qqReviewerRetry.ts), never the owner first. Absent: nothing is sent (the work stays unpassed).
  toReviewerHelp?(projectId: string, builderId: string, help: QQReviewerHelp): void
  // The pauses before each of Evani.App's own retries of a reviewer that failed to run (tests make them short).
  reviewerRetryMs?: readonly number[]
  // The owner's picked reviewer has every Claude account full: its review waits (never fails) and the owner gets one card
  // (`card`); undefined once an account has room again and the review carries on by itself (that card is closed).
  waitCard?(projectId: string, builderId: string, card: QQReviewerCard | undefined): void
  // The chosen reviewer can't do this review (OWN-10, src/shared/qqReviewerSwitch.ts): the reviewer that stands in for it, the one
  // its card would recommend, with allowance left; never one in `tried`, the router's account check, OpenAI only on the owner's
  // existing Yes. Undefined (or absent): none, and the old order goes on (the orchestrator, then the card).
  standIn?(projectId: string, builderId: string, o: { kind: QQReviewKind; pick: QQReviewerPick; from?: QQReviewerPick; why: string; tried: readonly string[]; builder: QQBuilder }): QQStandInCandidate | undefined
  // The stand-in's review finished: the owner's one plain notice, with no buttons, where his card would have been.
  standInNotice?(projectId: string, builderId: string, o: { text: string; standIn: QQStandIn; builder: QQBuilder }): void
  // A plain note for the owner with nothing to answer: the review went back to its best version by itself (QQ-20).
  notice?(projectId: string, builderId: string, text: string): void
  // A changed file's size, for splitting a big review into parts (unknown: counted as small).
  size?(file: string): QQFileSize | undefined
  runState(projectId: string, builderId: string): QQRunState
  // Restart & update is pausing every session (pauseGateCore.ts toolsBlocked): a reviewer mid-turn
  // isn't cut off (its answer, and the tokens spent on it, are kept); no new turn is asked of it.
  updatePending?(projectId: string): boolean
  // Restart & update is waiting for running work to finish (pauseGateCore.ts level 'starts'): no new round starts
  // (a round already under way finishes); the builder asks again after the restart.
  startBlocked?(projectId: string): boolean
  // asker: a shared review's worker that asked for it (its answer goes there only; promptStageReviewCore.ts).
  toUser(projectId: string, builderId: string, issues: QQIssue[], asker?: string): void
  toSteps(projectId: string, builderId: string, issues: QQIssue[]): void
  notes?(projectId: string): string[] // the reviewer's standing notes (safety guide, folder rule, ...)
  // The builder's slowest steps since its last review (workHabitsHook.ts roundTiming): told to the reviewer and,
  // with the result, to the builder for its next round. Taking them starts the next round's count.
  timing?(projectId: string, builderId: string): StepTime[]
  // A step of a Visual review, for the helper's own chat (src/shared/reviewRounds.ts): `runId` is the helper's run.
  // Best effort: never awaited, and a failure never touches the review.
  record?(projectId: string, runId: string, rec: ReviewRecord): void
  now(): number
  log?(line: string): void
  timeoutMs?: number
  collectMs?: number
  pollMs?: number
  outsideWaitMs?: number // how often a review waiting for Claude room or a Yes looks again
  progressMs?: number
  callLimitMs?: number // QQ_CALL_LIMIT_MS; Infinity: never "still running" (a wrapper bounds the call itself)
}

export interface QQCallOptions {
  signal?: AbortSignal // the tool call was cancelled (the builder's turn was interrupted)
  progress?: (p: { elapsedMs: number; message: string }) => void
  // What the review is doing now, at each step ("reviewing part 3 of 12"): the builder's Threads row.
  status?: (phase: string) => void
  // A shared review whose work changed after it stopped at its cap (promptStagesCore.ts beginReview):
  // let it re-check the work once more without a round (qqIsRecheck), instead of the closed reply.
  recheck?: boolean
  // Evani.App started this review by itself (qqAutoReviewCore.ts), with nothing new handed in: the very pictures it
  // refused last time, found again unchanged, count nothing new and send nothing (qqVisualNoPacket, QQ-15).
  auto?: boolean
}

export interface QQCallResult {
  text: string
  outcome?: QQOutcome
  // The chosen reviewer couldn't run and another stands in (OWN-10): the same review runs again on it at once (request()).
  switched?: true
}

type Wait<T> = { ok: true; value: T } | { ok: false; kind: 'skipped' | 'paused' | 'stopped'; why: string }

const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000))

// What a reviewer's brief can show (qqReviewBrief lists the same twelve), as pictures for its turn.
const picturesOf = (inputs: Pick<QQInputs, 'images'>): QQPicture[] => inputs.images.slice(0, 12).map((file) => ({ file, label: file.split(/[\\/]/).pop() ?? file }))

// Views split so no one look holds more than its share of pictures. Never refused for size: more views, more looks.
function qqVisualLooks(views: readonly QQVisualView[]): QQVisualView[][] {
  const looks: QQVisualView[][] = []
  let now: QQVisualView[] = []
  let pictures = 0
  for (const v of views) {
    if (now.length && pictures + v.parts.length > QQ_VISUAL_PICTURES_PER_LOOK) {
      looks.push(now)
      now = []
      pictures = 0
    }
    now.push(v)
    pictures += v.parts.length
  }
  if (now.length) looks.push(now)
  return looks
}

// ---- A review that outlives the call waiting on it (QQ_CALL_LIMIT_MS) ----

// One running review: what it is doing, and the call waiting on it now (none: between calls).
export interface QQLive {
  started: number
  phase: string
  abort: AbortController // a waiting call that is cut off cancels the review (as before)
  waiter: QQCallOptions | null
}
export const qqLive = (now: number): QQLive => ({ started: now, phase: 'gathering what the reviewer needs', abort: new AbortController(), waiter: null })

// The options a running review is given: its progress and steps go to whichever call waits on it now.
export function qqLiveOptions(l: QQLive, extra: Pick<QQCallOptions, 'recheck' | 'auto'> = {}): QQCallOptions {
  return {
    signal: l.abort.signal,
    progress: (p) => l.waiter?.progress?.(p),
    status: (phase) => {
      l.phase = phase
      try { l.waiter?.status?.(phase) } catch { /* a row that can't be updated never breaks the review */ }
    },
    ...extra
  }
}

// Never a pass: the review hasn't ended. Said so the builder calls again rather than ending or redoing work.
export const QQ_STILL_RUNNING_MARK = 'the review is still running'
export const qqStillRunningText = (l: QQLive, now: number): string =>
  `${QQ_LABEL}: ${QQ_STILL_RUNNING_MARK} (${l.phase}; ${minutes(now - l.started)} min so far). It has NOT passed and nothing was skipped. ` +
  `Call ${QQ_TOOL} again (the same arguments are fine) to keep waiting for this same review: it does not start a new one. ` +
  `Don't change the files under review meanwhile (a change makes its result stale).`

// The call `o` waits for the running review `l` (its result `done`), at most `limitMs`; then `still()`.
// Its cancel cancels the review only while it waits; once it has returned, the review is no longer its.
export function qqAwaitLive<T>(l: QQLive, done: Promise<T>, o: QQCallOptions, limitMs: number, still: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let over = false
    const cut = () => l.abort.abort()
    const leave = () => {
      over = true
      if (timer) clearTimeout(timer)
      o.signal?.removeEventListener('abort', cut)
      if (l.waiter === o) l.waiter = null
    }
    l.waiter = o
    if (o.signal?.aborted) cut()
    else o.signal?.addEventListener('abort', cut, { once: true })
    const timer = Number.isFinite(limitMs) ? setTimeout(() => { if (!over) { leave(); resolve(still()) } }, Math.max(0, limitMs)) : undefined
    done.then(
      (v) => { if (!over) { leave(); resolve(v) } },
      (e) => { if (!over) { leave(); reject(e) } }
    )
  })
}

export function createQQController(deps: QQDeps) {
  const timeoutMs = deps.timeoutMs ?? QQ_TIMEOUT_MS
  const collectMs = deps.collectMs ?? QQ_COLLECT_MS
  const pollMs = deps.pollMs ?? QQ_POLL_MS
  const progressMs = deps.progressMs ?? QQ_PROGRESS_MS
  const callLimitMs = deps.callLimitMs ?? QQ_CALL_LIMIT_MS
  const log = (line: string) => deps.log?.(line)
  const updating = (projectId: string): boolean => {
    try {
      return !!deps.updatePending?.(projectId)
    } catch {
      return false
    }
  }
  // No new round starts while an update is pending (waiting or pausing).
  const startBlocked = (projectId: string): boolean => {
    if (updating(projectId)) return true
    try {
      return !!deps.startBlocked?.(projectId)
    } catch {
      return false
    }
  }
  const UPDATE_PAUSE = { kind: 'paused', why: QQ_UPDATE_PAUSE_WHY } as const
  const UPDATE_PAUSE_WAIT = { ok: false, ...UPDATE_PAUSE } as const
  const key = (projectId: string, builderId: string) => `${projectId}\n${builderId}\n${deps.consent(projectId, builderId) ?? ''}`
  const sessions = new Map<string, { session: QQSession; profile: QQProfile; spec: QQReviewerSpec }>()
  const inFlight = new Map<string, { scope: string[]; abort: AbortController; why?: { kind: 'paused' | 'stopped' | 'skipped'; text: string } }>()
  const gateBlocked = new Set<string>()
  // Reviews still running after the call that asked for them returned "still running" (QQ_CALL_LIMIT_MS).
  const live = new Map<string, { l: QQLive; done: Promise<QQCallResult> }>()

  function closeSession(k: string): void {
    const s = sessions.get(k)
    sessions.delete(k)
    s?.session.close()
  }

  // A new task on the same orchestrator cannot keep an earlier task's idle
  // reviewer child or retry gate. Worker IDs retain their own consent scope.
  function syncConsent(projectId: string, builderId: string): void {
    const prefix = `${projectId}\n${builderId}\n`
    const current = key(projectId, builderId)
    for (const [k, flight] of inFlight) if (k.startsWith(prefix) && k !== current) {
      flight.why ??= { kind: 'skipped', text: QQ_OFF_TEXT }
      flight.abort.abort()
    }
    for (const k of sessions.keys()) if (k.startsWith(prefix) && k !== current) closeSession(k)
    for (const k of gateBlocked) if (k.startsWith(prefix) && k !== current) gateBlocked.delete(k)
  }

  // Waits for `work`, but never past the deadline, a Pause, a Stop or the call being cancelled.
  // `step`: what it waits for, in the log ("gathering the work", "waiting for the reviewer").
  async function bounded<T>(projectId: string, builderId: string, k: string, work: (signal: AbortSignal) => Promise<T>, deadline: number, what: string, late: string, step = what): Promise<Wait<T>> {
    const flight = inFlight.get(k)
    const ac = new AbortController()
    return new Promise<Wait<T>>((resolve) => {
      let done = false
      let misses = 0
      const finish = (w: Wait<T>) => {
        if (done) return
        done = true
        clearInterval(poll)
        clearTimeout(timer)
        if (!w.ok) ac.abort()
        resolve(w)
      }
      const look = () => {
        // The poll boundary: this runs from a timer, where a throw is an uncaught error of the whole app
        // ("A JavaScript error occurred in the main process": a shared review's saved stage record not
        // found under the origin it began with, 2026-10-24). A check that throws is logged once with
        // its step and the timer keeps running; still throwing after QQ_UNREADABLE_POLLS looks in a row,
        // the wait ends as not reviewed: never a pass, never "QQloop is off".
        try {
          if (key(projectId, builderId) !== k || !deps.consent(projectId, builderId)) return finish({ ok: false, kind: 'skipped', why: QQ_OFF_TEXT })
          misses = 0
          if (flight?.why) return finish({ ok: false, kind: flight.why.kind, why: flight.why.text })
          const state = deps.runState(projectId, builderId)
          // An update pause: the reviewer stops at its next step by itself; its answer is waited for.
          if (state === 'paused' && !updating(projectId)) return finish({ ok: false, kind: 'paused', why: 'the job was paused' })
          if (state === 'stopped') return finish({ ok: false, kind: 'stopped', why: 'the job was stopped' })
        } catch (e) {
          if (++misses === 1) log(`${projectId}/${builderId}: its check while ${step} failed (${clipWhy(e)}); held at the review step, the check runs again`)
          if (misses >= QQ_UNREADABLE_POLLS) {
            log(`${projectId}/${builderId}: its check while ${step} failed ${misses} times in a row; this review ends not passed`)
            finish({ ok: false, kind: 'skipped', why: QQ_UNREADABLE_WHY })
          }
        }
      }
      const poll = setInterval(look, pollMs)
      const timer = setTimeout(() => finish({ ok: false, kind: 'skipped', why: late }), Math.max(0, deadline - deps.now()))
      flight?.abort.signal.addEventListener('abort', look, { once: true })
      look()
      if (done) return
      Promise.resolve().then(() => {
        if (key(projectId, builderId) !== k || !deps.consent(projectId, builderId)) throw new Error(QQ_OFF_TEXT)
        return work(ac.signal)
      }).then(
        (value) => finish({ ok: true, value }),
        (e) => finish({ ok: false, kind: 'skipped', why: `${what}: ${clipWhy(e)}` })
      )
    })
  }

  // The builder's call: a review already running for it (an earlier call returned "still running") is
  // waited for again, never started twice; otherwise a new one starts. Either way the call waits at
  // most callLimitMs, then says it is still running (not passed); the review itself carries on.
  async function request(projectId: string, builderId: string, args: unknown, o: QQCallOptions = {}): Promise<QQCallResult> {
    const k = key(projectId, builderId)
    const running = live.get(k)
    // A call already waits for it: as before, no second waiter (a duplicate call is told it's in progress).
    if (running?.l.waiter) return { text: qqClosedText({ ...(deps.load(projectId, builderId) ?? ({} as QQState)), stage: 'reviewing' }) }
    if (running) {
      log(`${projectId}/${builderId}: asked again while its review runs (${running.l.phase}); waiting for that same review`)
      return qqAwaitLive(running.l, running.done, o, callLimitMs, () => ({ text: qqStillRunningText(running.l, deps.now()) }))
    }
    const l = qqLive(deps.now())
    l.waiter = o // its first steps are said before the review's first wait
    const done = reviewSwitching(projectId, builderId, args, qqLiveOptions(l, { ...(o.recheck ? { recheck: true } : {}), ...(o.auto ? { auto: true } : {}) }))
    const entry = { l, done }
    live.set(k, entry)
    done.then(() => { if (live.get(k) === entry) live.delete(k) }, () => { if (live.get(k) === entry) live.delete(k) })
    return qqAwaitLive(l, done, o, callLimitMs, () => {
      log(`${projectId}/${builderId}: its call waited ${minutes(deps.now() - l.started)} min; told the review is still running (${l.phase})`)
      return { text: qqStillRunningText(l, deps.now()) }
    })
  }

  // The review, and again on the reviewer that stands in each time the chosen one couldn't run (OWN-10): one live review,
  // so a call that returned "still running" meanwhile joins it. Never more than QQ_STANDIN_MAX switches; a cut-off call
  // (Stop, a pause, an update) ends it as it is.
  async function reviewSwitching(projectId: string, builderId: string, args: unknown, o: QQCallOptions): Promise<QQCallResult> {
    let result = await review(projectId, builderId, args, o)
    for (let n = 0; result.switched && n < QQ_STANDIN_MAX && !o.signal?.aborted && !startBlocked(projectId); n++) {
      log(`${projectId}/${builderId}: the review runs again on the reviewer standing in (${n + 1} of ${QQ_STANDIN_MAX})`)
      result = await review(projectId, builderId, args, o)
    }
    return result
  }

  async function review(projectId: string, builderId: string, args: unknown, o: QQCallOptions = {}): Promise<QQCallResult> {
    syncConsent(projectId, builderId)
    if (!deps.consent(projectId, builderId)) return { text: QQ_OFF_TEXT }
    const k = key(projectId, builderId)
    const req = qqRequestOf(args)
    if (!req.summary) return { text: `${QQ_LABEL}: give ${QQ_SUMMARY_ASK}, then call ${QQ_TOOL} again.` }
    const existing = deps.load(projectId, builderId)
    if (inFlight.has(k)) return { text: qqClosedText({ ...(existing ?? ({} as QQState)), stage: 'reviewing' }) }
    if (existing?.stage === 'capped' && !(o.recheck && qqIsRecheck(existing, req))) return { text: qqClosedText(existing) }
    const runNow = deps.runState(projectId, builderId)
    if (runNow === 'stopped') return { text: qqClosedText({ ...(existing ?? ({} as QQState)), stage: 'stopped' }) }
    let b = deps.builder(projectId, builderId)
    // QQloop's checks (QQ-13): only the agreed ones are on for this review; the decision is kept on the state below.
    const checks = qqChecksOf(existing, b, req, deps.now())
    if (checks.reviews) b = { ...b, reviews: checks.reviews }
    // Agreed now: the decision. Kept from an earlier review while the helper asks for other checks: that they stay, and why.
    const modeLine = checks.decision ? (checks.changed ? qqModeLine(checks.decision) : qqModeKeptLine(checks.decision, req.mode)) : null
    if (checks.decision && checks.changed) log(`${projectId}/${builderId}: ${QQ_LABEL} checks ${checks.decision.mode} (${checks.decision.by})`)
    // The owner turned Visual review off for this job (its card): with nothing else to review, it isn't asked again.
    if (existing?.visualOff && (existing.kind === 'visual' || !b.reviews || b.reviews.code === false)) return { text: qqVisualOffText(existing.visualOff.words) }
    const now = deps.now()
    const profile = qqProfileOf({ task: b.task, summary: req.summary, files: b.files, scope: req.scope, raised: b.raised })
    let state =
      existing ??
      qqNew({ cap: b.briefCap ?? b.defaultCap ?? deps.settingsCap(), capFrom: b.briefCap ? 'brief' : 'setting', profile, now })
    // A task with Visual review alone starts there. With both, Code review runs first (end(), below).
    if (!existing && qqFirstKind(b.reviews) === 'visual') state = { ...state, kind: 'visual', visual: qqVisualState(state) }
    if (b.reviews?.codeReviewer && !state.codePicked) state = { ...state, codePicked: true }
    if (checks.decision) state = { ...state, mode: checks.decision }
    state = qqSubmit(state, req, { now, profile, ...(b.mark ? { mark: b.mark } : {}) })
    state = { ...state, taskId: deps.consent(projectId, builderId) }
    deps.save(projectId, builderId, state)
    const sub = state.subs[state.subs.length - 1]
    const visual = state.kind === 'visual'
    const reviewKind: QQReviewKind = visual ? 'visual' : 'code'
    // Another reviewer stands in for the chosen one in this review (OWN-10): it is this review's pick. The owner's saved
    // choice is untouched, and the next review goes back to it.
    const standing = qqActiveStandIn(state.standIn, reviewKind)
    if (standing && b.reviews) b = { ...b, reviews: visual ? { ...b.reviews, visual: standing.pick } : { ...b.reviews, codeReviewer: standing.pick } }
    const pickNow = visual ? b.reviews?.visual : b.reviews?.codeReviewer
    log(`${projectId}/${builderId}: review ${sub.n} asked (${req.partial ? 'partial' : 'full'}, ${profile})`)

    const abort = new AbortController()
    const scope = [...(req.scope.files ?? []), ...(req.scope.captures ?? [])]
    const flight = { scope, abort } as { scope: string[]; abort: AbortController; why?: { kind: 'paused' | 'stopped' | 'skipped'; text: string } }
    inFlight.set(k, flight)
    const started = deps.now()
    // One reviewer call's deadline; a review split into parts gives each part (and its retry) its own.
    let deadline = started + timeoutMs
    // What it is doing now: in each progress note, and on the builder's row (o.status).
    let phaseNow = 'gathering what the reviewer needs'
    const phase = (what: string) => {
      phaseNow = what
      try { o.status?.(what) } catch { /* a row that can't be updated never breaks the review */ }
    }
    phase(phaseNow)
    // Visual review's steps, for the helper's own chat (src/shared/reviewRounds.ts): one record each, in order.
    const runId = b.builderRun ?? builderId
    const recRound = Math.min(state.full + 1, state.cap)
    let recN = 0
    // Which AI is reviewing (its label, "(OpenAI)" on an OpenAI account): every reviewer step names it in the thread, and
    // the result the helper gets says it, so the owner and the orchestrator can see his pick was used. `looked`: it answered.
    let byNow: string | undefined
    let looked = false
    // The owner's pick moved to another Claude account of the bundle (QQ-07): the one line that says why, in the result.
    let movedLine: string | undefined
    const note = (who: ReviewRecord['who'], step: ReviewRecord['step'], text: string, extra: Partial<ReviewRecord> = {}) => {
      if (!deps.record) return
      const rec: ReviewRecord = { v: 1, id: `${sub.n}:${++recN}:${step}`, at: deps.now(), round: recRound, ...(req.partial ? { partial: true } : {}), who, step, text, ...(who === 'reviewer' && byNow ? { by: byNow } : {}), ...extra }
      safely(() => deps.record!(projectId, runId, rec))
    }
    if (visual) note('helper', 'ask', req.summary?.trim() || 'Asked for a QQloop visual review.')
    const progress = o.progress
      ? setInterval(() => {
          const elapsed = deps.now() - started
          o.progress!({ elapsedMs: elapsed, message: `${QQ_LABEL}: ${phaseNow} (${Math.round(elapsed / 1000)} s)` })
        }, progressMs)
      : null
    // The call was cut off. Only a job the user stopped ends the review for good; a turn cut off by a
    // usage limit, an account switch or an interrupted session leaves it skipped, so it runs again
    // (recorded as "stopped", the shared review sat stuck until a file changed).
    const onCancel = () => {
      let stoppedJob = false
      try { stoppedJob = deps.runState(projectId, builderId) === 'stopped' } catch { /* unknown: not stopped */ }
      flight.why ??= stoppedJob ? { kind: 'stopped', text: 'the job was stopped' } : { kind: 'skipped', text: QQ_CUT_OFF_WHY }
      abort.abort()
    }
    o.signal?.addEventListener('abort', onCancel, { once: true })
    // This round's slowest steps (taken once the work is gathered): the reviewer's input, and the builder's next round.
    let timed: StepTime[] = []
    const end = (ended: QQOutcome): QQCallResult => {
      // Code review is over with Visual review still to come: the run isn't finished, and Visual is never skipped.
      const next = !visual && b.reviews?.visual && !ended.state.visualOff && (ended.kind === 'pass' || ended.kind === 'capped') ? qqAndNowVisual(ended) : ended
      // The reviewer really answered: the count of its failed runs is over (QQ-16).
      const answered = looked || ['pass', 'fix', 'capped', 'partial'].includes(ended.kind)
      const { reviewerRuns: _runs, ...cleared } = next.state
      const answeredOutcome: QQOutcome = answered && next.state.reviewerRuns ? { ...next, state: cleared } : next
      // A stand-in's review finished (OWN-10): kept as the record of who really did it, no longer this review's pick, and
      // the owner's one notice goes out below. The code review's stand-in ends with it too when visual review comes next.
      const stoodIn = answered ? qqActiveStandIn(answeredOutcome.state.standIn, reviewKind) : undefined
      const finishedStandIn: QQStandIn | undefined = stoodIn ? { ...stoodIn, active: false, finished: { at: deps.now(), outcome: ended.kind } } : undefined
      const outcome: QQOutcome = finishedStandIn ? { ...answeredOutcome, state: { ...answeredOutcome.state, standIn: finishedStandIn } } : answeredOutcome
      // Its saved state can't be read now (the poll boundary above): nothing is saved or handed on, the
      // reviewer closes, and the work is held at its review step: not passed, not "QQloop is off".
      let now: string | undefined
      try { now = deps.consent(projectId, builderId) } catch (e) {
        log(`${projectId}/${builderId}: review ${sub.n} couldn't read its saved state while ending (${clipWhy(e)}); held at the review step, nothing saved`)
        closeSession(k)
        return { text: QQ_UNREADABLE_TEXT }
      }
      if (`${projectId}\n${builderId}\n${now ?? ''}` !== k || !now) { closeSession(k); return { text: QQ_OFF_TEXT } }
      deps.save(projectId, builderId, outcome.state)
      if (outcome.toUser.length) safely(() => deps.toUser(projectId, builderId, outcome.toUser))
      if (outcome.toSteps.length) safely(() => deps.toSteps(projectId, builderId, outcome.toSteps))
      if (outcome.card) { const card = outcome.card; safely(() => deps.toCard?.(projectId, builderId, card)) }
      if (outcome.notice) { const text = outcome.notice; safely(() => deps.notice?.(projectId, builderId, text)) }
      if (outcome.help) { const help = outcome.help; safely(() => deps.toHelp?.(projectId, builderId, help)) }
      if (outcome.reviewerHelp) { const help = outcome.reviewerHelp; safely(() => deps.toReviewerHelp?.(projectId, builderId, help)) }
      if (finishedStandIn) {
        const notice = qqStandInNotice(finishedStandIn, ended.kind)
        log(`${projectId}/${builderId}: review ${sub.n} finished on the reviewer standing in (${finishedStandIn.label}); the owner is told`)
        safely(() => deps.standInNotice?.(projectId, builderId, { text: notice, standIn: finishedStandIn, builder: b }))
      }
      if (qqFinal(outcome.state) || outcome.handBack || outcome.kind === 'paused' || outcome.kind === 'stopped' || outcome.kind === 'skipped') closeSession(k)
      log(`${projectId}/${builderId}: review ${sub.n} → ${outcome.kind}${outcome.round ? ` (round ${outcome.round} of ${outcome.state.cap})` : ''}`)
      const carryOn = outcome.kind === 'fix' || outcome.kind === 'partial' || outcome.kind === 'not_counted'
      const timing = carryOn ? builderTimingNote(timed) : null
      const reviewedBy = visual && looked && byNow ? `Reviewed by ${byNow}.` : null
      // The owner-confirmed ask for pictures stays the first words of its message; the checks line follows it.
      const body = outcome.text ?? qqToolText(outcome)
      const checksFirst = modeLine && !outcome.autoRetake ? `${modeLine}\n\n` : ''
      const checksAfter = modeLine && outcome.autoRetake ? `\n\n${modeLine}` : ''
      const text = `${checksFirst}${body}${checksAfter}${timing ? `\n\n${timing}` : ''}${reviewedBy ? `\n\n${reviewedBy}` : ''}${movedLine ? `\n\n${movedLine}` : ''}${finishedStandIn ? `\n\n${qqStandInResultLine(finishedStandIn)}` : ''}`
      // What went back to the helper ends this round in its chat; a pass, the last round or a stop ends the review.
      // The upgrade brief went to the helper whole; the box already shows it in the reviewer's answer, so not twice.
      if (visual) note('reviewer', 'result', qqWithoutUpgradeBrief(text), { outcome: outcome.kind, final: reviewResultFinal(outcome.kind, qqFinal(outcome.state)) })
      return { text, outcome }
    }
    // The reviewer for this review couldn't run (OWN-10): the one that stands in, saved with the review, and a result that
    // makes request() run the same review again on it. Undefined: none can (none with allowance left, or this review
    // already switched QQ_STANDIN_MAX times), and the caller goes on as before.
    const switchReviewer = (cur: QQState, held: QQOutcome, why: string): QQCallResult | undefined => {
      if (!pickNow || !deps.standIn) return undefined
      const prev = qqActiveStandIn(cur.standIn, reviewKind)
      if (prev && prev.tried.length > QQ_STANDIN_MAX) return undefined
      let next: QQStandInCandidate | undefined
      try { next = deps.standIn(projectId, builderId, { kind: reviewKind, pick: pickNow, ...(prev ? { from: prev.from } : {}), why, tried: prev?.tried ?? [], builder: b }) }
      catch (e) { log(`${projectId}/${builderId}: no reviewer could be found to stand in (${clipWhy(e)})`); return undefined }
      if (!next) return undefined
      const standIn = qqNewStandIn({ kind: reviewKind, failed: pickNow, failedLabel: byNow ?? pickNow.model, ...(prev ? { prev } : {}), next, why, now: deps.now() })
      const { reviewerRuns: _spent, ...fresh } = held.state
      log(`${projectId}/${builderId}: review ${sub.n}: the chosen reviewer couldn't run (${clipWhy(why)}); ${standIn.label} stands in for this review`)
      phase(`switching to ${standIn.label}`)
      return { ...end({ ...held, state: { ...fresh, standIn }, text: qqStandInCallAgainText(standIn, QQ_TOOL) }), switched: true }
    }
    const skip = (w: { kind: 'skipped' | 'paused' | 'stopped'; why: string; missed?: string[]; of?: number }) => {
      const cur = deps.load(projectId, builderId) ?? state
      // A reviewer the owner chose that can't run: a card, and the work waits. Never swapped, never "skipped, so carry on".
      if (w.kind === 'skipped' && pickNow && w.why !== QQ_OFF_TEXT) {
        byNow ??= reviewerName({ engine: pickNow.engine, model: pickNow.model })
        const held = qqVisualNotRun(cur, w.why, { now: deps.now() })
        const text = visual ? held.text : held.text?.replace('QQloop visual review', 'QQloop code review')
        // It failed to run, and Evani.App's own retries of the same reviewer are spent (QQ-16): the orchestrator is asked to
        // sort it out, up to QQ_REVIEWER_HELP_TRIES times, each followed by a fresh set of retries; only then the owner's
        // one card, which says what was tried. Never another reviewer in its place, never a pass.
        // The call that asked was cut off (its turn interrupted): nothing failed and nothing is the owner's to decide; the
        // work waits and the review runs again when it is asked again (QQ-16).
        if (w.why === QQ_CUT_OFF_WHY) return end({ ...held, ...(text ? { text } : {}) })
        // It can't do this review (OWN-10): another reviewer with allowance left stands in for this review only, and the
        // review runs again on it at once. No card, no wait; the old order below only when none can.
        const switched = !w.missed?.length && !w.why.includes(QQ_OFF_TEXT) ? switchReviewer(cur, held, w.why) : undefined
        if (switched) return switched
        // Nobody could stand in: this review is back on the owner's own choice, and its card says so.
        if (qqActiveStandIn(held.state.standIn, reviewKind)) held.state = { ...held.state, standIn: { ...held.state.standIn!, active: false } }
        if (!w.missed?.length && !w.why.includes(QQ_OFF_TEXT) && qqReviewerRunFailure(w.why)) {
          const runs = cur.reviewerRuns ?? { tries: 0, help: 0, at: 0, why: '' }
          const tries = runs.tries
          const n = runs.help + 1
          if (n <= QQ_REVIEWER_HELP_TRIES) {
            const help: QQReviewerHelp = { n, of: QQ_REVIEWER_HELP_TRIES, why: w.why, tries, reviewer: byNow ?? pickNow.model, kind: reviewKind }
            log(`${projectId}/${builderId}: review ${sub.n}: the reviewer still couldn't run after ${tries} retries (${clipWhy(w.why)}); asking the orchestrator (${n} of ${QQ_REVIEWER_HELP_TRIES})`)
            return end({ ...held, state: { ...held.state, reviewerRuns: { tries: 0, help: n, at: deps.now(), why: w.why.slice(0, 400) } }, text: qqReviewerHelpResult(reviewKind, w.why, { n, of: QQ_REVIEWER_HELP_TRIES, tries }), reviewerHelp: help })
          }
          // The owner's card: his Try again starts the whole ladder afresh.
          const { reviewerRuns: _spent, ...fresh } = held.state
          return end({ ...held, state: fresh, ...(text ? { text } : {}), card: { type: 'reviewer-down', kind: reviewKind, why: w.why, pick: pickNow, tried: { tries, helped: runs.help } } })
        }
        return end({ ...held, ...(text ? { text } : {}), card: { type: 'reviewer-down', kind: reviewKind, why: w.why, pick: pickNow, ...(w.missed?.length ? { missed: w.missed, of: w.of } : {}) } })
      }
      const out = qqSkip(cur, w.why, { now: deps.now(), kind: w.kind })
      return end(w.kind === 'stopped' ? { ...out, state: qqStopped(out.state, 'The job was stopped.') } : out)
    }
    try {
      // Restart & update is pending (waiting or pausing): no reviewer turn starts; the builder asks again after the restart.
      if (startBlocked(projectId)) return skip(UPDATE_PAUSE)
      if (runNow === 'paused') return skip({ kind: 'paused', why: 'the job was paused' })
      // Over one reviewer call's limit: reviewed in parts, then one combined pass (src/shared/qqBatch.ts).
      // Never refused, skipped or passed for its size. Within the limit: one call, exactly as before.
      const batch = !visual && qqNeedsBatch(req, qqUnreviewed(state))
      // What the reviewer needs, gathered by Evani.App (so it doesn't explore). In parts: per part, below.
      // Visual review gathers none of it: only its packet, further down.
      let inputs: QQInputs = { changed: [], checks: [], images: [], notes: [] }
      if (!batch && !visual) {
        const gathered = await bounded(projectId, builderId, k, () => deps.collect({ projectId, builderId, request: req, submission: sub.n, builder: b }), Math.min(deadline, started + collectMs), "couldn't gather the work", 'took too long gathering the work', 'gathering the work')
        if (gathered.ok) inputs = gathered.value
        else if (gathered.kind !== 'skipped') return skip(gathered)
        else inputs = { changed: b.files, checks: [], images: [], notes: [`Evani.App ${gathered.why}; read the changed files yourself.`] }
      }
      if (startBlocked(projectId)) return skip(UPDATE_PAUSE)
      try {
        timed = deps.timing?.(projectId, builderId) ?? []
      } catch {
        timed = []
      }
      const timingNote = reviewerTimingNote(timed)
      if (timingNote && !visual) inputs = { ...inputs, notes: [...(inputs.notes ?? []), timingNote] }
      // What goes with the reviewer's turns: the gathered pictures (OpenAI's reviewer attaches them; Claude's reads them).
      let turnPictures: readonly QQPicture[] = picturesOf(inputs)
      state = qqReviewing(deps.load(projectId, builderId) ?? state)
      deps.save(projectId, builderId, state)

      // Revalidate even cached sessions on EVERY round; identity includes engine/account/model/effort.
      let s = sessions.get(k)
      let replacements = 0
      // No allowed reviewer has room (Claude is full and OpenAI isn't allowed, or isn't ready): the review
      // WAITS, it is never skipped or passed. Its row says what for; Stop, pause and the owner's Yes (or
      // room coming back on Claude) are all looked for here. It never moves to another provider by itself.
      let waited = false
      // The owner's one "every Claude account is full" card for this review (QQ-07): raised once, closed when it carries on.
      let fullCard: string | undefined
      const waitForReviewer = async (signal: AbortSignal): Promise<QQReviewerSpec> => {
        for (;;) {
          if (signal.aborted) {
            if (fullCard) { fullCard = undefined; safely(() => deps.waitCard?.(projectId, builderId, undefined)) }
            throw new Error('the review ended while waiting for a reviewer')
          }
          try {
            const spec = await Promise.resolve(deps.reviewer(projectId, { ...b, reviewKind }, profile, { sub: sub.n, builderId }))
            if (fullCard) { fullCard = undefined; safely(() => deps.waitCard?.(projectId, builderId, undefined)) }
            return spec
          } catch (e) {
            if (!isQQNoReviewer(e)) throw e
            const offer = (e as { offer?: QQOffer }).offer
            const full = (e as { full?: QQAllFull }).full
            const standing = offer ? deps.outsideOffer?.(projectId, builderId, sub.n, offer) : undefined
            // Every Claude account is full for the chosen model, and another reviewer has allowance left (OWN-10): no
            // waiting and no card; this review stands it in (skip(), below, saves which).
            if (full && pickNow && deps.standIn) {
              const fullWhy = `${full.accounts.length > 1 ? `all ${full.accounts.length} of your Claude accounts are` : 'your Claude account is'} full for ${full.model}`
              let other: QQStandInCandidate | undefined
              try { other = deps.standIn(projectId, builderId, { kind: reviewKind, pick: pickNow, why: fullWhy, tried: qqActiveStandIn((deps.load(projectId, builderId) ?? state).standIn, reviewKind)?.tried ?? [], builder: b }) } catch { other = undefined }
              if (other) {
                if (fullCard) { fullCard = undefined; safely(() => deps.waitCard?.(projectId, builderId, undefined)) }
                throw new Error(fullWhy)
              }
            }
            if (!waited) log(`${projectId}/${builderId}: review ${sub.n} is waiting for a reviewer: ${clipWhy(e)}`)
            waited = true
            if (full && pickNow && !fullCard) {
              fullCard = e.message
              const card: QQReviewerCard = { type: 'reviewer-down', kind: reviewKind, why: e.message, pick: pickNow, ...(full.resetsAt ? { resetsAt: full.resetsAt } : {}), full: { count: full.accounts.length, model: full.model, ...(full.first ? { first: full.first } : {}) } }
              safely(() => deps.waitCard?.(projectId, builderId, card))
            }
            phase(full
              ? `waiting: ${e.message.replace(/^All \d+ of your Claude accounts are full for [^,]+, so this review is waiting\.\s*/, 'all your Claude accounts are full. ')}`
              : standing === 'declined'
              ? 'waiting for room on Claude (you said No to using OpenAI for this review)'
              : offer?.asked ? 'waiting for your Yes to use OpenAI, as was asked (a card is asking you)'
              : offer ? 'waiting for room on Claude, or your Yes to use OpenAI (a card is asking you)' : 'waiting for room on Claude (no other reviewer is allowed)')
            await new Promise<void>((resolve) => {
              const t = setTimeout(done, deps.outsideWaitMs ?? QQ_OUTSIDE_WAIT_MS)
              function done() { clearTimeout(t); signal.removeEventListener('abort', done); resolve() }
              signal.addEventListener('abort', done, { once: true })
            })
          }
        }
      }
      // Which reviewer, without opening it: waits while none has room. "Couldn't be chosen", never "No reviewer is
      // available" (wrong while an account has room). The owner's pick moved inside the bundle: its line, once.
      const chooseReviewer = async (): Promise<Wait<QQReviewerSpec>> => {
        const selected = await bounded(projectId, builderId, k, (signal) => waitForReviewer(signal), deps.now() + QQ_WAIT_FOR_REVIEWER_MS, 'The reviewer couldn’t be chosen', 'Reviewer availability could not be confirmed in time', 'choosing a reviewer')
        if (waited) { deadline = deps.now() + timeoutMs; waited = false }
        if (selected.ok && selected.value.moved && selected.value.moved !== movedLine) {
          movedLine = selected.value.moved
          log(`${projectId}/${builderId}: review ${sub.n}: ${movedLine}`)
          phase(movedLine.replace(/\.$/, ''))
        }
        return selected
      }
      // A usage-limit refusal goes back to choosing the reviewer, which moves it inside the bundle or waits for room
      // (QQ-07). The owner's pick keeps doing so until room comes (QQ-16); an automatic choice gives up sooner, as before.
      const usageMoves = pickNow ? QQ_REVIEWER_USAGE_MOVES : 2
      // The owner's chosen reviewer failed to run (QQ-16): Evani.App runs the same reviewer again by itself, after a pause,
      // up to QQ_REVIEWER_RUN_TRIES times. The count is saved with the review, so a restart carries on from it. False: no
      // try left, or it can't go on now (stopped, paused, an update); the caller ends the review with what it has.
      const retryRun = async (why: string): Promise<boolean> => {
        if (!pickNow || why.includes(QQ_OFF_TEXT) || !qqReviewerRunFailure(why)) return false
        const cur = deps.load(projectId, builderId) ?? state
        const runs = cur.reviewerRuns ?? { tries: 0, help: 0, at: 0, why: '' }
        if (runs.tries >= QQ_REVIEWER_RUN_TRIES) return false
        const tries = runs.tries + 1
        state = { ...cur, reviewerRuns: { ...runs, tries, at: deps.now(), why: why.slice(0, 400) } }
        deps.save(projectId, builderId, state)
        const wait = qqReviewerRetryPause(tries, deps.reviewerRetryMs)
        log(`${projectId}/${builderId}: review ${sub.n}: the reviewer failed to run (${clipWhy(why)}); the same reviewer again in ${Math.round(wait / 1000)} s (try ${tries} of ${QQ_REVIEWER_RUN_TRIES})`)
        phase(`the reviewer failed to run, so it runs again (${tries} of ${QQ_REVIEWER_RUN_TRIES})`)
        await new Promise<void>((resolve) => {
          const sig = flight.abort.signal
          if (sig.aborted || wait <= 0) return resolve()
          const t = setTimeout(done, wait)
          function done() { clearTimeout(t); sig.removeEventListener('abort', done); resolve() }
          sig.addEventListener('abort', done, { once: true })
        })
        if (flight.why || flight.abort.signal.aborted || startBlocked(projectId)) return false
        deadline = deps.now() + timeoutMs
        return true
      }
      // Why it can't go on now, after a retry was refused for a stop, a pause or an update.
      const haltedNow = (): Wait<never> | undefined =>
        flight.why ? { ok: false, kind: flight.why.kind, why: flight.why.text } : startBlocked(projectId) ? UPDATE_PAUSE_WAIT : undefined
      const select = async () => {
        for (;;) {
          const selected = await chooseReviewer()
          if (!selected.ok) return selected
          const spec = selected.value
          if (key(projectId, builderId) !== k || !deps.consent(projectId, builderId)) return { ok: false as const, kind: 'skipped' as const, why: QQ_OFF_TEXT }
          if (s && (s.profile !== profile || s.session.closed || JSON.stringify(s.spec) !== JSON.stringify(spec))) { closeSession(k); s = undefined }
          byNow = reviewerName(spec) ?? byNow
          if (s) return { ok: true as const, value: s }
          let session: QQSession
          try { session = deps.open({ projectId, builderId, profile, spec, system: visual ? qqVisualReviewerSystem(deps.notes?.(projectId) ?? []) : qqReviewerSystem(profile, deps.notes?.(projectId) ?? []), cwd: b.cwd, ...(visual ? { visual: true } : {}) }) }
          catch (e) {
            const why = `the reviewer couldn't start: ${clipWhy(e)}`
            const retryable = deps.reviewerFailed?.(spec, why)
            if (replacements < usageMoves && retryable) { replacements++; continue }
            if (!retryable && await retryRun(why)) continue
            const halted = !retryable && !!pickNow && haltedNow()
            if (halted) return halted
            return { ok: false as const, kind: 'skipped' as const, why: retryable ? 'No reviewer could complete this review with the available usage. The work has not passed review.' : why }
          }
          s = { session, profile, spec }
          sessions.set(k, s)
          state = { ...state, reviewer: spec.label }
          deps.save(projectId, builderId, state)
          return { ok: true as const, value: s }
        }
      }
      const late = `the reviewer took longer than ${minutes(timeoutMs)} minutes`
      const round = state.full + 1
      // Asks the current reviewer `text`; `base` is the turn a replacement reviewer starts from.
      // `once`: no retry of a reviewer that fails to run (the confirming look: if it can't run, the first look stands).
      const asker = (base: string, once = false) => {
        let earlierAnswer = ''
        return async (text: string): Promise<Wait<string>> => {
          let answer = await bounded(projectId, builderId, k, (signal) => s!.session.ask(text, signal, turnPictures), deadline, 'the reviewer failed', late, 'waiting for the reviewer')
          while (!answer.ok && answer.kind === 'skipped' && !startBlocked(projectId)) {
            const usage = !!s && !!deps.reviewerFailed?.(s.spec, answer.why)
            if (usage) {
              if (replacements >= usageMoves) break
              replacements++
            } else if (once || !(await retryRun(answer.why))) {
              const halted = haltedNow()
              if (halted && pickNow && qqReviewerRunFailure(answer.why)) return halted
              break
            }
            closeSession(k)
            s = undefined
            const next = await select()
            if (!next.ok) return next
            // Same submission/round, with the work and open findings, never a duplicate counted failure.
            const continuation = text === base ? base : `${base}\n\nEarlier reviewer reply (data):\n<earlier-reply>${earlierAnswer.slice(0, 16000)}</earlier-reply>\n\n${text}`
            answer = await bounded(projectId, builderId, k, (signal) => s!.session.ask(continuation, signal, turnPictures), deadline, 'the reviewer failed', late, 'waiting for the reviewer')
          }
          // Remember the last live quota refusal even when the bounded replacement budget is spent.
          if (!answer.ok && answer.kind === 'skipped' && s && deps.reviewerFailed?.(s.spec, answer.why)) answer = { ...answer, why: 'No reviewer could complete this review with the available usage. The work has not passed review.' }
          if (answer.ok) earlierAnswer = answer.value
          return answer
        }
      }
      // One reply in the required shape: asked once more for valid JSON; still not readable, a failure.
      const readReply = async (ask: (text: string) => Promise<Wait<string>>, first: string): Promise<Wait<QQReply>> => {
        let answer = await ask(first)
        if (!answer.ok) return answer
        let parsed = parseQQReply(answer.value)
        if (!parsed.ok && updating(projectId)) return UPDATE_PAUSE_WAIT
        if (!parsed.ok) {
          log(`${projectId}/${builderId}: invalid reply (${parsed.error}); asked again`)
          answer = await ask(QQ_JSON_REQUEST)
          if (!answer.ok) return answer
          parsed = parseQQReply(answer.value)
          if (!parsed.ok) return { ok: false, kind: 'skipped', why: `the reviewer's reply couldn't be read twice (${parsed.error})` }
        }
        return { ok: true, value: parsed.reply }
      }

      // ---- Visual review: pictures and numbers only ----
      if (visual) {
        const asOf = () => deps.load(projectId, builderId) ?? state
        phase('gathering the pictures')
        const got = deps.packet
          ? await bounded(projectId, builderId, k, async () => deps.packet!({ projectId, builderId, request: req, submission: sub.n, builder: b, expected: qqWantedViews(asOf()) }), Math.min(deadline, started + collectMs), "couldn't gather the pictures", 'took too long gathering the pictures', 'gathering the pictures')
          : ({ ok: true, value: { ok: false, why: 'pictures can\'t be gathered here' } as QQPacketResult } as const)
        if (!got.ok && (got.kind !== 'skipped' || got.why === QQ_OFF_TEXT)) return skip(got)
        // Evani.App's own gather was slow or failed: no strike against the helper and no card (qqVisualGatherFailed).
        if (!got.ok) return end(qqVisualGatherFailed(asOf(), got.why, { now: deps.now() }))
        // Which packet it was and how its views are taken (QQ-15): Evani.App's own re-run of the same one counts nothing new.
        const which = { ...(o.auto ? { auto: true } : {}), ...(got.value.sig ? { sig: got.value.sig } : {}) }
        let firstTry = got.value
        // The helper's pictures are missing or refused: Evani.App's own backup capture runs first, by itself (QQ-17). Only
        // when it gives nothing usable either does the old order go on: the helper, then the orchestrator, then the owner.
        let backupWhy: string | undefined
        if (!firstTry.ok && deps.backupCapture) {
          const refusedWhy = firstTry.why
          const backup = await bounded(projectId, builderId, k, async () => deps.backupCapture!({ projectId, builderId, request: req, submission: sub.n, builder: b, why: refusedWhy }), Math.min(deadline, deps.now() + collectMs), "couldn't take its own backup pictures", 'took too long taking its own backup pictures', 'taking its own backup pictures')
          if (!backup.ok && (backup.kind === 'stopped' || backup.kind === 'paused' || backup.why === QQ_OFF_TEXT)) return skip(backup)
          // A backup with no picture in it is no backup: a review with no pictures never counts or passes.
          if (backup.ok && backup.value.ok && !backup.value.packet.views.some((x) => x.parts.length)) backupWhy = 'it came back with no pictures'
          else if (backup.ok && backup.value.ok) {
            log(`${projectId}/${builderId}: the helper's pictures couldn't be used (${refusedWhy.slice(0, 200)}); Evani.App took them itself by ${backup.value.path}`)
            firstTry = { ok: true, packet: backup.value.packet, ...(firstTry.sig ? { sig: firstTry.sig } : {}) }
          } else backupWhy = backup.ok ? (backup.value as { why: string }).why : backup.why
        }
        if (!firstTry.ok) {
          const v = firstTry
          const why = backupWhy ? `${v.why}. Evani.App's own backup capture didn't get usable pictures either: ${backupWhy}` : v.why
          return end(qqVisualNoPacket(asOf(), why, { now: deps.now(), ...which, ...(v.methods ? { methods: v.methods } : {}), ...(v.retake ? { retake: v.retake } : {}), ...(v.detail ? { detail: v.detail } : {}), ...(v.noPictures ? { noPictures: true } : {}), ...(backupWhy ? { backup: backupWhy } : {}) }))
        }
        const packet = firstTry.packet
        // Earlier rounds' views (qqVisualViews.ts): a reworded one is the same view; a reference comes over from its kept
        // copy, or is noted when none is left; a picture of the work in no form here is taken again, by Evani.App itself
        // where it knows the page, else by the helper. The owner's card only when a fresh picture really can't be had.
        const match = qqMatchViews(asOf(), packet, { exists: (f) => deps.pictureExists?.(f) ?? true })
        packet.views.push(...match.carry)
        if (match.retake.length) {
          const failed: string[] = []
          // Why each couldn't be had, grouped by reason so many views read as a few short lines, never one
          // sentence per view (the "Capture the Island" review, 26 Nov 2026: 25 repeats of the same sentence).
          const byReason = new Map<string, string[]>()
          const because = (why: string, name: string) => { failed.push(name); byReason.set(why, [...(byReason.get(why) ?? []), name]) }
          const skippedWhy = new Map((packet.skipped ?? []).map((x) => [x.view, x.why]))
          const pageOf = req.scope.urls?.length === 1 ? req.scope.urls[0] : undefined
          for (const r of match.retake) {
            const url = r.url ?? pageOf
            const width = r.width ?? (url ? 1280 : undefined)
            const handed = skippedWhy.get(r.name)
            if (!url || !width || !deps.recapture) {
              because(handed ? `found, but ${handed}` : !url ? 'not handed in, and Evani.App has no page address to take a picture itself' : 'not handed in, and Evani.App can\'t take screenshots here', r.name)
              continue
            }
            phase(`taking a fresh picture of "${r.name}"`)
            const shot = await deps.recapture({ projectId, builderId, submission: sub.n, name: r.name, url, width }).catch((e: unknown) => ({ ok: false as const, why: clipWhy(e) }))
            if (shot.ok) packet.views.push({ name: r.name, url, width, parts: [{ label: `${width} px, taken by Evani.App`, role: 'ours', file: shot.file, numbers: {}, by: 'evani' }] })
            else because(`Evani.App's own screenshot (${url} at ${width} px) failed: ${shot.why}`, r.name)
          }
          if (failed.length) {
            const reasons = [...byReason].map(([why, names]) => `${qqGroupViewNames(names)}: ${why}`)
            const why = `${failed.length === 1 ? '1 view' : `${failed.length} views`} from earlier rounds ${failed.length === 1 ? 'is' : 'are'} missing this round. ${reasons.join('. ')}`
            return end(qqVisualNoPacket(asOf(), why, { now: deps.now(), ...which, missingViews: failed, methods: failed.map((view) => ({ view, method: 'hidden-browser' as const })) }))
          }
        }
        // Last round's picture of each part and whether it is byte for byte the same: worked out by Evani.App from the
        // files, never asked of the helper (QQ-17; a view with no earlier round is simply new).
        const lastPictures = qqVisualState(asOf()).previous?.pictures?.filter((p) => deps.pictureExists?.(p.file) ?? true)
        if (lastPictures?.length) {
          try { qqEarlierRound(packet, lastPictures, { renamed: match.renamed, outDir: path.dirname(packet.views[0]?.parts[0]?.file ?? '.') }) } catch (e) { log(`${projectId}/${builderId}: last round's pictures couldn't be compared (${clipWhy(e)})`) }
        }
        state = qqReviewing(qqVisualAccepted(asOf(), packet, match.renamed))
        deps.save(projectId, builderId, state)
        const before = qqVisualState(state).previous
        const looks = qqVisualLooks(packet.views)
        const seen: { name: string; reviewed: boolean; trend?: 'first' | 'better' | 'same' | 'worse' }[] = []
        const findings: QQVisualFinding[] = []
        const setAside: QQVisualFinding[] = []
        const explained: { number: string; visible_cause: string }[] = []
        const summaries: string[] = []
        const briefs: QQUpgradeBrief[] = [] // each look's upgrade brief (QQ-08), merged into the round's
        const basis = qqHasReference(packet) ? ('reference' as const) : ('intent' as const)
        let unconfirmed = false
        // A fresh reviewer each look: it sees only what is in the packet.
        const freshLook = async () => {
          closeSession(k)
          s = undefined
          replacements = 0
          deadline = deps.now() + timeoutMs
          return select()
        }
        for (const [i, views] of looks.entries()) {
          phase(looks.length > 1 ? `the reviewer is looking at part ${i + 1} of ${looks.length} of the pictures` : 'the reviewer is looking at the pictures')
          if (startBlocked(projectId)) return skip(UPDATE_PAUSE)
          const chosen = await freshLook()
          if (!chosen.ok) return skip(chosen)
          const shown = new Set(views.map((v) => v.name))
          // Last round's pictures of these views (under a view's earlier name too), except a reference carried into this round.
          const here = new Set(views.flatMap((v) => v.parts.filter((p) => p.by === 'evani' && p.role === 'reference').map((p) => p.file)))
          const viewOf = (label: string) => { const n = label.split(' · ')[0]; return match.renamed[n] ?? n }
          const previous = before ? { ...before, pictures: before.pictures.filter((p) => shown.has(viewOf(p.label)) && !here.has(p.file) && (deps.pictureExists?.(p.file) ?? true)).slice(0, QQ_VISUAL_PICTURES_PER_LOOK) } : undefined
          const brief = qqVisualBrief({ packet: { ...packet, views }, round: Math.min(round, state.cap), cap: state.cap, partial: req.partial, original: b.reviews?.original ?? b.original, ...(previous ? { previous } : {}), ...(looks.length > 1 ? { part: { index: i + 1, of: looks.length } } : {}) })
          turnPictures = brief.pictures
          // Each picture with the role the helper handed it in with: a reference photo (the target) keeps its own label,
          // not the view's, so the thread never captions it like the renders beside it (reviewRounds.ts).
          const shownPictures: ReviewPicture[] = [
            ...views.flatMap((v) =>
              v.parts.map((p): ReviewPicture => (p.role === 'reference' ? { file: p.file, label: p.label, view: v.name, role: 'reference' } : { file: p.file, label: `${v.name} · ${p.label}`, view: v.name, role: 'capture' }))
            ),
            ...(previous?.pictures ?? []).map((p): ReviewPicture => ({ file: p.file, label: p.label, earlier: true, ...(p.role ? { role: p.role === 'reference' ? 'reference' : 'capture' } : {}) }))
          ]
          note('reviewer', 'brief', brief.text, { pictures: shownPictures })
          const ask = asker(brief.text)
          let answer = await ask(brief.text)
          if (!answer.ok) return skip(updating(projectId) && answer.kind !== 'stopped' ? UPDATE_PAUSE : answer)
          let parsed = parseVisualReply(answer.value)
          if (!parsed.ok) {
            log(`${projectId}/${builderId}: invalid reply (${parsed.error}); asked again`)
            answer = await ask(QQ_VISUAL_JSON_REQUEST)
            if (!answer.ok) return skip(answer)
            parsed = parseVisualReply(answer.value)
            if (!parsed.ok) return skip({ kind: 'skipped', why: `the reviewer's reply couldn't be read twice (${parsed.error})` })
          }
          // Every view looked at, or it isn't a review of them (a long or shortened name still matches: qqMatchReviewedViews).
          const names = views.map((v) => v.name)
          // By name, or picture by picture for a view of several (a video's stills): the brief numbers them per look.
          let matched = qqMatchReviewedViews(views, parsed.reply.views)
          if (matched.missed.length) {
            answer = await ask(qqVisualMissingRequest(matched.missed))
            if (!answer.ok) return skip(answer)
            const again = parseVisualReply(answer.value)
            if (again.ok) { parsed = again; matched = qqMatchReviewedViews(views, again.reply.views) }
            const missed = matched.missed
            if (missed.length) return skip({ kind: 'skipped', why: `the reviewer didn't look at every view: it missed ${missed.length} of ${names.length} (${missed.map((n) => `"${n}"`).join(', ')})`, missed, of: names.length })
          }
          if (parsed.reply.unread) log(`${projectId}/${builderId}: ${parsed.reply.unread} of the reviewer's findings couldn't be read; the others are kept`)
          // The picture pair each finding names (QQ-18), from this look's numbering to the files.
          const named = { ...parsed.reply, views: matched.views, findings: qqFindingsWithPictures(parsed.reply.findings, brief.pictures) }
          const reply = named.upgrade_brief ? { ...named, upgrade_brief: { ...named.upgrade_brief, basis } } : named
          if (reply.upgrade_brief) briefs.push(reply.upgrade_brief)
          const trends: Record<string, NonNullable<(typeof reply.views)[number]['trend']>> = {}
          for (const v of reply.views) if (v.trend) trends[v.name] = v.trend
          looked = true
          note('reviewer', 'reply', reviewReplyText(reply), { trends })
          seen.push(...reply.views)
          if (reply.summary) summaries.push(reply.summary)
          explained.push(...(reply.numbers_explained ?? []))
          // The confirming look: what a fresh reviewer can't see is set aside and shown, not sent back. Only when
          // something would go back. If it can't run, the first look stands and says so.
          const clean = qqVisualCleanFindings(reply.findings).kept
          const checked = clean.filter((f) => f.severity !== 'low' && !f.needs_user)
          if (QQ_VISUAL_CONFIRM_ON && checked.length) {
            phase(looks.length > 1 ? `a second look at part ${i + 1} of ${looks.length}` : 'a second look at what it found')
            const again = await freshLook()
            const body = qqVisualConfirmBrief(checked)
            const look = again.ok ? await asker(body, true)(body) : again
            const could = look.ok ? parseVisualConfirm(look.value) : undefined
            if (!look.ok && look.kind !== 'skipped') return skip(look)
            note('reviewer', 'second-look', reviewSecondLookText(checked, could))
            if (could) {
              setAside.push(...checked.filter((f) => !could.has(f.id)))
              findings.push(...clean.filter((f) => !checked.includes(f) || could.has(f.id)))
            } else {
              unconfirmed = true
              findings.push(...clean)
            }
          } else findings.push(...clean)
        }
        closeSession(k)
        const parts = packet.views.flatMap((v) => v.parts.map((p) => ({ view: v.name, part: p })))
        // The owner's KPI sheets (qqVisualSheet.ts) end the helper's result by their paths, so its thread shows them.
        const withSheets = (r: QQCallResult): QQCallResult => {
          const lines = [r.text, ...(packet.backup ? [qqBackupLine(packet.backup)] : []), ...(packet.sheets?.length ? [qqSheetsLine(packet.sheets)] : [])]
          return lines.length > 1 ? { ...r, text: lines.join('\n\n') } : r
        }
        const upgrade = qqMergeUpgradeBriefs(briefs, basis)
        return withSheets(end(qqVisualApply(asOf(), { verdict: findings.length ? 'needs_work' : 'pass', views: seen, findings, ...(explained.length ? { numbers_explained: explained } : {}), ...(summaries.length ? { summary: summaries.join(' ') } : {}), ...(upgrade ? { upgrade_brief: upgrade } : {}) }, {
          now: deps.now(),
          setAside,
          unconfirmed,
          numbers: parts.flatMap(({ view, part }) => Object.keys(part.numbers).length ? [`${view} · ${part.label}: ${Object.entries(part.numbers).map(([k, v]) => `${k} ${v}`).join(', ')}`] : []),
          pictures: parts.map(({ view, part }) => ({ file: part.file, label: `${view} · ${part.label}`, ...(part.role ? { role: part.role } : {}) })),
          ...(packet.build ? { build: packet.build } : {}),
          ...(match.missingReferences.length ? { missing: match.missingReferences } : {})
        })))
      }

      if (batch) {
        // ---- A review over one call's limit: in parts, then one combined pass ----
        const files = req.scope.files ?? []
        const aspects = [...(req.scope.aspects ?? []), ...qqUnreviewed(state)]
        const size = deps.size
          ? (f: string) => deps.size!(path.isAbsolute(f) ? f : path.resolve(b.cwd || '.', f))
          : undefined
        const parts = qqPlanParts({ files, captures: req.scope.captures ?? [], aspects, size })
        const totalFiles = new Set(files.map((f) => f.replace(/\\/g, '/').toLowerCase())).size
        log(`${projectId}/${builderId}: review ${sub.n} is over one reviewer call's limit (${totalFiles} files, ${new Set(aspects).size} aspects): reviewed in ${parts.length} parts, then one combined pass`)
        const unreviewedNow = new Set(qqUnreviewed(state))
        // The reviewer is checked once before part 1: a full account moves inside the bundle (or the review waits)
        // before any part is gathered or sent.
        const ready = await chooseReviewer()
        if (!ready.ok) return skip(updating(projectId) && ready.kind !== 'stopped' ? UPDATE_PAUSE : ready)
        // The last attempt sent nothing: no reviewer could be chosen or started.
        let notSent = false
        // Each attempt has a fresh reviewer (its context holds one part only) and its own deadline.
        const fresh = async (): Promise<Wait<unknown>> => {
          closeSession(k)
          s = undefined
          replacements = 0
          deadline = deps.now() + timeoutMs
          const chosen = await select()
          if (!chosen.ok) notSent = true
          return chosen
        }
        const reviewPart = async (part: QQPart): Promise<Wait<QQReply>> => {
          const preq = qqPartRequest(req, part)
          const pb: QQBuilder = { ...b, files: [...part.files] }
          phase(`reviewing part ${part.index} of ${part.of}`)
          log(`${projectId}/${builderId}: review ${sub.n}, part ${part.index} of ${part.of}`)
          deadline = deps.now() + timeoutMs
          const gathered = await bounded(projectId, builderId, k, () => deps.collect({ projectId, builderId, request: preq, submission: sub.n, builder: pb, part: part.index }), Math.min(deadline, deps.now() + collectMs), "couldn't gather the work", 'took too long gathering the work', `gathering part ${part.index} of ${part.of}`)
          let pin: QQInputs
          if (gathered.ok) pin = gathered.value
          else if (gathered.kind !== 'skipped') return gathered
          else pin = { changed: [...part.files], checks: [], images: [], notes: [`Evani.App ${gathered.why}; read the changed files yourself.`] }
          if (timingNote) pin = { ...pin, notes: [...(pin.notes ?? []), timingNote] }
          turnPictures = picturesOf(pin)
          if (startBlocked(projectId)) return UPDATE_PAUSE_WAIT
          const chosen = await fresh()
          if (!chosen.ok) return chosen
          const base = `${qqPartNote(part, totalFiles)}${qqReviewBrief({ request: preq, submission: sub.n, round: Math.min(round, state.cap), cap: state.cap, inputs: pin, original: b.original, open: state.open, unreviewed: part.aspects.filter((a) => unreviewedNow.has(a)), asked: state.asked })}`
          const ask = asker(base)
          const got = await readReply(ask, base)
          if (!got.ok) return got
          let reply = got.value
          // This part's own aspects, each reviewed once (asked once more, as a single review does).
          const own = Object.fromEntries(part.aspects.map((a) => [a, !!state.aspects[a]]))
          const gap = req.partial || updating(projectId) ? [] : qqCoverageGap({ aspects: own }, reply)
          if (gap.length) {
            const more = await ask(qqCoverageRequest(gap))
            if (more.ok) {
              const p = parseQQReply(more.value)
              if (p.ok) reply = { ...p.reply, aspects: [...(reply.aspects ?? []), ...(p.reply.aspects ?? [])] }
            } else if (more.kind !== 'skipped') return more
          }
          return { ok: true, value: reply }
        }
        // Tried once more after a failure; failing again fails the whole review (never a pass). Not when nothing was
        // sent (no reviewer could be chosen or started: an instant retry can't help, and nothing "couldn't be reviewed"),
        // and an account's limit isn't a failed try: the next one goes to another account of the bundle, or waits.
        const twice = async (what: string, run: () => Promise<Wait<QQReply>>): Promise<Wait<QQReply>> => {
          let why = ''
          let moves = 0
          for (let attempt = 1; attempt <= 2; attempt++) {
            if (startBlocked(projectId)) return UPDATE_PAUSE_WAIT
            notSent = false
            const r = await run()
            if (r.ok || r.kind !== 'skipped') return r
            why = r.why
            if (why === QQ_OFF_TEXT || notSent) {
              log(`${projectId}/${builderId}: review ${sub.n}, ${what}: nothing was sent (${why})`)
              return r
            }
            if (qqAccountLimitWhy(why) && moves < QQ_ACCOUNT_MOVES) {
              moves++
              attempt--
              log(`${projectId}/${builderId}: review ${sub.n}, ${what}: refused for an account's limit (${why}); trying it on another account`)
              continue
            }
            log(`${projectId}/${builderId}: review ${sub.n}, ${what}: attempt ${attempt} failed (${why})${attempt === 1 ? '; trying it once more' : ''}`)
          }
          return { ok: false, kind: 'skipped', why: qqPartFailedWhy(what, why) }
        }
        const results: QQPartResult[] = []
        for (const part of parts) {
          const r = await twice(`part ${part.index} of ${part.of}`, () => reviewPart(part))
          if (!r.ok) return skip(updating(projectId) && r.kind !== 'stopped' ? UPDATE_PAUSE : r)
          results.push({ part, reply: r.value })
        }
        const mergeText = qqMergeBrief({ request: req, submission: sub.n, round: Math.min(round, state.cap), cap: state.cap, results, open: state.open })
        phase(`the combined pass over all ${parts.length} parts`)
        const merged = await twice('the combined pass', async () => {
          const chosen = await fresh()
          if (!chosen.ok) return chosen
          return readReply(asker(mergeText), mergeText)
        })
        if (!merged.ok) return skip(updating(projectId) && merged.kind !== 'stopped' ? UPDATE_PAUSE : merged)
        closeSession(k)
        return end(qqApply(deps.load(projectId, builderId) ?? state, qqMergeReply(results, merged.value, state.open), { now: deps.now() }))
      }

      phase('the reviewer is reviewing the work')
      const selected = await select()
      if (!selected.ok) return skip(selected)
      const brief = qqReviewBrief({ request: req, submission: sub.n, round: Math.min(round, state.cap), cap: state.cap, inputs, original: b.original, open: state.open, unreviewed: qqUnreviewed(state), asked: state.asked })
      const ask = asker(brief)
      let answer = await ask(brief)
      if (!answer.ok) return skip(updating(projectId) && answer.kind !== 'stopped' ? UPDATE_PAUSE : answer)
      let parsed = parseQQReply(answer.value)
      // Not readable and Evani.App is pausing (the reviewer was stopped at a step): never asked again now.
      if (!parsed.ok && updating(projectId)) return skip(UPDATE_PAUSE)
      if (!parsed.ok) {
        // Asked once more for valid JSON; still not readable: the review is skipped (the reason is kept).
        log(`${projectId}/${builderId}: invalid reply (${parsed.error}); asked again`)
        answer = await ask(QQ_JSON_REQUEST)
        if (!answer.ok) return skip(answer)
        const again = parseQQReply(answer.value)
        if (!again.ok) return skip({ kind: 'skipped', why: `the reviewer's reply couldn't be read twice (${again.error})` })
        parsed = again
      }
      let reply = parsed.reply
      // A pass with aspects never reviewed: asked once to review them; else it can't pass yet.
      // (Not while Evani.App is pausing: the reply counts as it is, and can't pass with the gap.)
      const gap = req.partial || updating(projectId) ? [] : qqCoverageGap(state, reply)
      if (gap.length) {
        const more = await ask(qqCoverageRequest(gap))
        if (more.ok) {
          const p = parseQQReply(more.value)
          if (p.ok) reply = { ...p.reply, aspects: [...(reply.aspects ?? []), ...(p.reply.aspects ?? [])] }
        } else if (more.kind !== 'skipped') return skip(more)
      }
      return end(qqApply(deps.load(projectId, builderId) ?? state, reply, { now: deps.now() }))
    } catch (e) {
      return skip({ kind: 'skipped', why: `the review failed: ${clipWhy(e)}` })
    } finally {
      if (progress) clearInterval(progress)
      o.signal?.removeEventListener('abort', onCancel)
      if (inFlight.get(k) === flight) inFlight.delete(k)
    }
  }

  // The builder tries to end its run. A reason: it is sent back once to ask for a review. Null: it may end.
  function stopGate(projectId: string, builderId: string, changed: number): string | null {
    syncConsent(projectId, builderId)
    if (!deps.consent(projectId, builderId)) return null
    const k = key(projectId, builderId)
    if (inFlight.has(k)) {
      // Its review still runs and no call waits for it (its last call said "still running"): ending now
      // would cancel it, so it is sent back once to call again for the result.
      const running = live.get(k)
      if (running && !running.l.waiter) {
        if (!gateBlocked.has(k)) {
          gateBlocked.add(k)
          return `${QQ_LABEL}: ${QQ_STILL_RUNNING_MARK} (${running.l.phase}) and has not passed. Call ${QQ_TOOL} again to wait for its result before you end.`
        }
        gateBlocked.delete(k) // sent back once already: it may end (as with any send-back)
      }
      return null
    }
    const state = deps.load(projectId, builderId)
    const d = qqMayEnd(state, changed)
    if (d.end) {
      gateBlocked.delete(k)
      return null
    }
    if (gateBlocked.has(k)) {
      // Sent back once already: it ends anyway; the loop ends with it (what's left goes to Next steps).
      gateBlocked.delete(k)
      return null
    }
    gateBlocked.add(k)
    return qqStopReason(d.why)
  }

  // A merge into the main branch (mergeGateCore.ts): why the builder's review hasn't passed yet, or null (it passed,
  // the loop is over, or the task has no review). Only reads: never counts as a send-back.
  function mergeGate(projectId: string, builderId: string, changed: number): string | null {
    syncConsent(projectId, builderId)
    if (!deps.consent(projectId, builderId)) return null
    if (inFlight.has(key(projectId, builderId))) return 'it is still running'
    const d = qqMayEnd(deps.load(projectId, builderId), changed)
    return d.end ? null : d.why
  }

  // The builder's run ended. finished: by itself; stopped: you stopped it; died: it failed or was cut
  // off mid-loop (a seeded fix run picks it up: seedFor); handedOver: a fresh worker carries the loop on.
  function builderEnded(projectId: string, builderId: string, how: 'finished' | 'stopped' | 'died' | 'handedOver'): QQState | undefined {
    syncConsent(projectId, builderId)
    if (!deps.consent(projectId, builderId)) return undefined
    const k = key(projectId, builderId)
    const flight = inFlight.get(k)
    if (flight) {
      flight.why ??= { kind: how === 'stopped' ? 'stopped' : 'skipped', text: how === 'stopped' ? 'the job was stopped' : 'the builder ended' }
      flight.abort.abort()
    }
    closeSession(k)
    gateBlocked.delete(k)
    const state = deps.load(projectId, builderId)
    if (!state || qqFinal(state)) return state
    if (how === 'handedOver') return state
    if (how === 'stopped') {
      const next = qqStopped(state)
      deps.save(projectId, builderId, next)
      return next
    }
    if (how === 'died') {
      const next = { ...state, died: true }
      deps.save(projectId, builderId, next)
      return next
    }
    const { state: next, toSteps } = qqEnd(state, { now: deps.now() })
    deps.save(projectId, builderId, next)
    if (toSteps.length) safely(() => deps.toSteps(projectId, builderId, toSteps))
    return next
  }

  // The − / + on the thread's stage. Lowered to rounds already done: the loop ends at the cap now.
  function setRounds(projectId: string, builderId: string, cap: number): QQState | undefined {
    if (!deps.consent(projectId, builderId)) return undefined
    const state = deps.load(projectId, builderId)
    if (!state || qqFinal(state)) return state
    let next = qqSetCap(state, qqRoundsOf(cap), 'run')
    if (next.full >= next.cap && !inFlight.has(key(projectId, builderId))) {
      const left = next.open
      next = { ...next, stage: 'capped', why: `Stopped after ${next.full} rounds (the round cap); the rest went to Next steps.` }
      if (left.length) safely(() => deps.toSteps(projectId, builderId, left))
      closeSession(key(projectId, builderId))
    }
    deps.save(projectId, builderId, next)
    return next
  }

  // The builder took its next step after the issues came back: it's fixing them.
  function stepTaken(projectId: string, builderId: string): void {
    if (!deps.consent(projectId, builderId)) return
    if (inFlight.has(key(projectId, builderId))) return
    const state = deps.load(projectId, builderId)
    if (state?.stage === 'issues') deps.save(projectId, builderId, qqFixing(state))
  }

  return {
    request,
    syncConsent,
    stopGate,
    mergeGate,
    builderEnded,
    setRounds,
    stepTaken,
    // Files in the review that's in progress (the edit guard).
    scopeOf: (projectId: string, builderId: string): string[] => inFlight.get(key(projectId, builderId))?.scope ?? [],
    reviewing: (projectId: string, builderId: string): boolean => inFlight.has(key(projectId, builderId)),
    // The call waiting on this builder's running review is answered from outside (qqCallWatchCore.ts backstop): the review
    // carries on with no call waiting, so the builder's next call waits for it. Its "still running" words, or null: none runs.
    letGoOfCall(projectId: string, builderId: string): string | null {
      const running = live.get(key(projectId, builderId))
      if (!running) return null
      running.l.waiter = null
      return qqStillRunningText(running.l, deps.now())
    },
    // A fresh worker picking up a builder that died mid-loop gets this in its brief.
    seedFor: (state: QQState | undefined, lastSummary?: string): string | null => qqSeed(state, lastSummary),
    // Everything of a project (its Stop): every review in progress ends, every reviewer closes.
    stopProject(projectId: string): void {
      for (const [k, f] of inFlight) {
        if (!k.startsWith(`${projectId}\n`)) continue
        f.why ??= { kind: 'stopped', text: 'the job was stopped' }
        f.abort.abort()
      }
      for (const k of [...sessions.keys()]) if (k.startsWith(`${projectId}\n`)) closeSession(k)
    },
    openSessions: (): number => sessions.size
  }
}

export type QQController = ReturnType<typeof createQQController>

// A dead builder's fresh worker: its continuation brief with the loop's open issues added.
export function withQQSeed(continuation: string | null, state: QQState | undefined, lastSummary?: string): string | null {
  if (continuation === null) return null // its own session resumes, with everything it knew
  const seed = qqSeed(state, lastSummary)
  return seed ? `${continuation}\n\n${seed}` : continuation
}

function clipWhy(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e)
  return (m || 'unknown error').replace(/\s+/g, ' ').slice(0, 200)
}

function safely(fn: () => void): void {
  try {
    fn()
  } catch {
    // A card or a Next step that couldn't be added never breaks the loop.
  }
}
