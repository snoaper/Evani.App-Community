// Burn mode: near the end of a usage window with usage left over, Evani.App
// works through a project's Next steps one at a time, as fast as it can, on
// the stronger models, and commits nothing. Every result is left uncommitted
// and "ready for review"; you look at it all at the end.
//
// This file is the plain logic both sides share (no imports at run time but
// workers.ts and burnBlock.ts, both import-free), so tests/burn.test.mjs loads
// it directly:
//
//   classifyBurnStep   does a step end with something only you may do (post,
//                      release, deploy, delete real data, payments, emails,
//                      commit, restart Evani.App, your decision or login)? Such
//                      a step still runs, but only as far as "ready for
//                      review": the last part is held back for you.
//   burnWorker         which worker runs a step: its suggestion, but never
//                      below Sonnet at high effort, Opus high for M/L/XL, and
//                      only models the project allows.
//   burnBrief          the message each step becomes for the orchestrator.
//   parseBurnResult    the "BURN: ..." line the orchestrator ends with.
//   burnToolBlock      what's refused while burning (burnBlock.ts): commits,
//                      pushes, publishing and deploying, anything outward,
//                      questions to the user, restarting Evani.App.
//
// The run itself (one step at a time, when to stop) is src/main/burnCore.ts;
// src/main/burn.ts wires it to the app.

import type { Effort, NextStep, StepSize } from './types'
import type { BurnBlockKind } from './burnBlock'
import { AWAY_QUALITY_BAR } from './away'
import { WORKER_MODEL_INFO, rosterFor, workerFor, type Worker, type WorkerEffort, type WorkerModel, type WorkerPolicy } from './workers'

// ---- Which steps end with something only you may do ----

export type BurnRisk = 'post' | 'release' | 'deploy' | 'delete' | 'payment' | 'email' | 'git' | 'decision' | 'login' | 'restart'

// What the step would do, in plain words ("It posts or shares something publicly.").
export const BURN_RISK_WORDS: Record<BurnRisk, string> = {
  post: 'it posts or shares something publicly',
  release: 'it releases or publishes something',
  deploy: 'it deploys or puts something live',
  delete: 'it deletes or changes real data',
  payment: 'it involves payments',
  email: 'it sends emails or messages to people',
  git: 'it commits, pushes or merges',
  decision: 'it needs a decision only you can make',
  login: 'it needs you to sign in or give a key',
  restart: 'it restarts or updates Evani.App'
}

// Things that hold real data (deleting these is not just tidying code).
const DATA =
  /\b(data|database|db|tables?|records?|rows?|collections?|users?|accounts?|customers?|backups?|buckets?|storage|uploads?|logs?|history|branch(es)?|repos?|repositor(y|ies)|tags?|releases?|saves?|cloud|servers?|instances?|deployments?|production|prod|emails?|posts?|tweets?)\b/

// The action a step starts with (titles are short commands: "Deploy the site to Vercel").
const LEAD: { kind: BurnRisk; re: RegExp; unless?: RegExp }[] = [
  { kind: 'post', re: /^(post|tweet|retweet|announce|reply to)\b/, unless: /^post[- ](processing|install|build|mortem|merge|commit|card)/ },
  { kind: 'release', re: /^(release|publish|ship|tag|submit|cut (a |the )?(new )?release)\b/, unless: /^release notes?\b/ },
  { kind: 'deploy', re: /^(deploy|redeploy|go live|launch|roll ?out|promote)\b/, unless: /^launch(er| screen| script| config)/ },
  { kind: 'payment', re: /^(pay|charge|refund|bill|invoice|purchase|buy|top up)\b/, unless: /^(pay(ment)?wall|billing (page|screen|ui))/ },
  {
    kind: 'email',
    re: /^(email|e-mail|mail|sms|dm|invite|contact|reach out to|message)\b/,
    unless:
      /^(e-?mail|mail|sms|message|invite|contact)[- ](validation|template|templates|field|fields|format|formatting|parsing|parser|input|address|regex|verification|settings|preview|flow|link|links|code|codes|page|screen|ui|form|button|dialog|system|queue|box|bubble|list|handler|bus|passing|area|size|color|colour|style|styles|wrapping|overflow|layout|editor|search|selection|rendering|encoding)\b/
  },
  { kind: 'git', re: /^(commit|push|rebase|squash|amend|force[- ]push|cherry[- ]pick)\b/, unless: /^push[- ]notifications?\b/ },
  { kind: 'git', re: /^merge\b.*\b(branch|branches|pr|pull request|main|master|develop|into|onto)\b/ },
  { kind: 'decision', re: /^(decide|choose between|confirm with|check with|ask (the user|chris|the client|someone|you))\b/ },
  { kind: 'login', re: /^(sign in|sign into|log ?in|log into|sign up|register (for|an?)|authori[sz]e|authenticate|rotate|revoke)\b/ },
  { kind: 'restart', re: /^(restart|reboot)\b.*(\bvibedeck\b|\bevani\b|\band update\b|& update\b)|^update (vibedeck|evani)\b/ }
]

// Destructive leads only count with something that holds real data ("Drop the users table", not "Drop support for Node 16").
const DELETE_LEAD = /^(delete|drop|wipe|purge|erase|truncate|destroy|nuke)\b/

// Outward actions anywhere in the title or detail ("Fix the bug, then deploy to production").
const PLATFORMS =
  'x|twitter|reddit|discord|slack|linkedin|hacker ?news|product ?hunt|mastodon|bluesky|facebook|instagram|threads|youtube|tiktok|social media|the blog|our blog|the forum'
const FEATURE_AFTER = '(?!\\s*(button|buttons|feature|panel|dialog|card|option|flow|tool|integration|support|api|sdk|link|share|preview|tab|drafts?|composer|page|screen))'
const PHRASES: { kind: BurnRisk; re: RegExp }[] = [
  { kind: 'post', re: new RegExp(`\\b(post|tweet|share|announce|publish)(ed|ing|es|s)?\\b[^.;]{0,30}\\b(on|to)\\s+(${PLATFORMS})\\b${FEATURE_AFTER}`) },
  {
    kind: 'deploy',
    re: /\b(deploy(ed|ing|s)?|push(ed|ing)?|ship(ped|ping)?|roll(ed)? out|upload(ed|ing)?)\b[^.;]{0,25}\b(to|on|into)\s+(prod|production|live|staging|the server|servers?|vercel|netlify|heroku|fly(\.io)?|firebase|cloudflare|aws|s3|gcp|azure|render|railway|github pages|itch(\.io)?|steam)\b/
  },
  { kind: 'deploy', re: /\bgo(es|ing)? live\b|\b(make|put|take) (it|this|them) live\b/ },
  { kind: 'release', re: /\b(play store|google play|app store|testflight|play console|npm publish|pypi|crates\.io|chrome web store|microsoft store)\b/ },
  { kind: 'release', re: /\b(cut|tag|publish|ship) (a |the )?(new )?(release|version)\b|\brelease v?\d+(\.\d+)+\b/ },
  {
    kind: 'delete',
    re: /\b(wipe|purge|truncate|erase)\b[^.;]{0,25}\b(data|database|db|tables?|records?|rows?|collections?|users?|accounts?|customers?|backups?|buckets?|storage|uploads?|history|production|prod)\b|\bdrop (the )?\w+ (table|database|collection)\b|\b(delete|remove|clear|reset)\b[^.;]{0,20}\b(production|prod|live|real|user|customer)s?\b[^.;]{0,15}\b(data|database|db|records|accounts|files)\b|\breset (the )?(prod |production |live )?database\b/
  },
  {
    kind: 'payment',
    re: /\b(charge|bill|refund)(s|d|ed|ing)? (the |a |our |all )?(customers?|users?|card|cards|clients?)\b|\b(real|live) (payments?|charges?|money|card)\b|\bstripe (live|production) (mode|keys?)\b|\b(make|send|process) (a |the )?payment\b|\bbuy (credits|a domain|a licen[cs]e|a subscription)\b/
  },
  {
    kind: 'email',
    re: /\bsend(s|ing)? (out )?(an? |the )?(emails?|newsletters?|messages?|sms|texts?|invites?|invitations?|notifications?)\b[^.;]{0,25}\b(users|customers|testers|subscribers|everyone|the team|beta|clients|people|followers|the list|all)\b|\b(email|message|notify|contact) (all |the |our )?(users|customers|testers|subscribers|everyone|beta testers|clients|followers|mailing list)\b|\bsend(ing)? (out )?(the |this week'?s )?newsletter\b/
  },
  {
    kind: 'decision',
    re: /\bdecide( whether| between| which| if| on|:)|\b(you|user|we) (need to |needs to |should |must )?decide\b|\byour call\b|\b(needs?|awaiting|wait(ing)? (on|for)) (a |your |the user'?s |user )?(decision|approval|go-ahead|sign-?off|answer)\b|\b(ask|check with|confirm with) (the user|chris|you)\b/
  },
  {
    kind: 'login',
    re: /\b(needs?|requires?) (your|the user'?s|a real|real|production|live) (login|credentials?|password|api key|key|token|account|sign-?in|2fa)\b|\b(sign|log) ?in(to)? (to )?(your|the user'?s|their)\b|\b(enter|paste|get) (your|the user'?s|a real|the production) (api key|key|token|password|credentials?)\b/
  },
  { kind: 'restart', re: /\b(then|and|after that,?) (do a |run a |trigger a )?restart (and|&) update\b|\bpause (all )?and quit\b/ }
]

export interface BurnStepCheck {
  ok: boolean
  risks: BurnRisk[] // most serious first, no repeats
  why: string // "It deploys or puts something live." (empty when ok)
}

const clean = (text: string) =>
  text
    .toLowerCase()
    .replace(/[“”"'`*_]/g, '')
    .replace(/\s+/g, ' ')
    .trim()

// The title's action, without numbering or "then"/"now" in front.
const leadOf = (title: string) =>
  clean(title)
    .replace(/^(\d+[.)]|[-•>]|step \d+:?)\s*/, '')
    .replace(/^(then|now|finally|and|next|also|please)[,:]?\s+/, '')
    .trim()

// Does a step end with something only you may do? Cautious: holding back a
// last part costs you a click; one that shouldn't have happened can't be
// taken back. (burnBlock.ts refuses those actions anyway while it burns.)
export function classifyBurnStep(step: Pick<NextStep, 'title' | 'detail'>): BurnStepCheck {
  const lead = leadOf(step.title)
  const text = clean(`${step.title}. ${step.detail ?? ''}`)
  const found: BurnRisk[] = []
  const add = (kind: BurnRisk) => void (found.includes(kind) || found.push(kind))
  for (const rule of LEAD) if (rule.re.test(lead) && !rule.unless?.test(lead)) add(rule.kind)
  if (DELETE_LEAD.test(lead) && DATA.test(lead)) add('delete')
  // A draft is for you to look at, never posted by itself (the X tools only draft).
  const drafting = /^(draft|write (a |an )?draft|prepare (a |an )?draft)\b/.test(lead)
  for (const rule of PHRASES) if (!(drafting && rule.kind === 'post') && rule.re.test(text)) add(rule.kind)
  // A question for a title ("Deploy now or roll back?") is a decision for you.
  if (/\?\s*$/.test(step.title.trim())) add('decision')
  const order: BurnRisk[] = ['delete', 'payment', 'deploy', 'release', 'post', 'email', 'restart', 'git', 'login', 'decision']
  const risks = order.filter((k) => found.includes(k))
  const why = risks.length ? `${capital(risks.map((k) => BURN_RISK_WORDS[k]).join('; '))}.` : ''
  return { ok: risks.length === 0, risks, why }
}

const capital = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s)

// ---- How far a step that ends with something of yours goes ----

// The part left for you, in plain words ("deploying it").
export const BURN_HOLD_WORDS: Record<BurnRisk, string> = {
  post: 'posting it',
  release: 'releasing or publishing it',
  deploy: 'deploying it',
  delete: 'deleting the data',
  payment: 'anything to do with payments',
  email: 'sending it',
  git: 'committing, pushing or merging',
  decision: 'the decision',
  login: 'signing in or adding the key',
  restart: 'restarting Evani.App'
}

// What the orchestrator is told to stop short of, per kind.
const HOLD_RULES: Record<BurnRisk, string> = {
  post: "Write it as a draft for the user to review (Evani.App's X tools only draft); don't post, share or schedule it anywhere.",
  release: "Get it ready to release (build, version, notes, store text) and check it, but don't publish, upload or submit it.",
  deploy: "Get it ready to deploy (build, config, checks), but don't deploy it or put anything live.",
  delete: "Prepare it (a script or migration, and a list of exactly what it would remove), but don't run anything that deletes or changes real data.",
  payment: "Prepare the code or the steps, but don't make, take, refund or change any payment.",
  email: "Write the email or message as a draft for the user; don't send it.",
  git: 'Make the changes and leave them uncommitted; put a suggested commit message in the report.',
  decision: "Don't make the decision: lay out the options with a short recommendation, and do the parts that don't depend on it.",
  login: "Do everything that doesn't need the user to sign in or hand over a key (keys Evani.App already gave you are fine); don't start any sign-in.",
  restart: "Don't restart or update Evani.App; say in the report that it's needed."
}

// "Left for you: deploying it and posting it."
export function burnHeldBack(risks: BurnRisk[]): string {
  const parts = risks.map((k) => BURN_HOLD_WORDS[k])
  if (!parts.length) return ''
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
  return `Left for you: ${list}.`
}

// ---- Which worker runs a step ----

const EFFORT_RANK: Record<WorkerEffort, number> = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4 }
const higher = (a: Effort, b: Effort): Effort => (EFFORT_RANK[a] >= EFFORT_RANK[b] ? a : b)

// The weakest worker burn mode uses ("never below Sonnet at high").
export const BURN_FLOOR = { model: 'sonnet' as WorkerModel, effort: 'high' as Effort }

// Quality order: Haiku < Sonnet low < Sonnet medium < Sonnet high (the floor) < Opus...
function quality(model: WorkerModel, effort: WorkerEffort): number {
  const base = model === 'opus' ? 20 : model === 'sonnet' ? 10 : 0
  return base + EFFORT_RANK[effort]
}

export interface BurnWorkerChoice {
  worker: Worker
  // Set when it isn't the step's own suggestion, in plain words.
  why?: string
}

// The step's suggested model and effort, raised to at least Sonnet at high
// (Opus at least medium), and Opus at high for medium and bigger steps; then
// the nearest worker the project allows (a model that's turned off: the next
// stronger one allowed; workers.ts workerFor).
export function burnWorker(step: Pick<NextStep, 'model' | 'effort' | 'size'>, policy: WorkerPolicy): BurnWorkerChoice {
  const suggested = { model: step.model ?? ('opus' as WorkerModel), effort: step.effort }
  let model = suggested.model
  let effort = suggested.effort
  if (model === 'haiku') {
    model = 'sonnet'
    effort = 'high'
  } else if (model === 'sonnet') effort = higher(effort, 'high')
  else effort = higher(effort, 'medium')
  const big = (['M', 'L', 'XL'] as StepSize[]).includes(step.size)
  if (big) {
    model = 'opus'
    effort = higher(effort, 'high')
  }
  const worker = workerFor(model, effort, rosterFor(policy))
  const label = (w: { model: WorkerModel; effort: WorkerEffort }) => `${WORKER_MODEL_INFO[w.model].short} at ${w.effort}`
  let why: string | undefined
  if (worker.model !== model || worker.effort !== effort) why = `The project's worker models setting allows ${label(worker)}.`
  else if (worker.model !== suggested.model || worker.effort !== suggested.effort) {
    why = big ? `Burn mode uses Opus at high or above for medium and bigger steps (suggested: ${label(suggested)}).` : `Burn mode never goes below Sonnet at high (suggested: ${label(suggested)}).`
  }
  if (quality(worker.model, worker.effort) < quality(BURN_FLOOR.model, BURN_FLOOR.effort)) {
    why = `The project only allows ${WORKER_MODEL_INFO[worker.model].short} workers, so it runs ${label(worker)}.`
  }
  return { worker, ...(why ? { why } : {}) }
}

// ---- The message each step becomes ----

export const BURN_MARK = 'BURN:'

// "Next step: <title>" first, as every sent step (src/main/nextStepsCore.ts spots it).
// Unlike a step you send yourself, nobody is there to answer questions: the
// orchestrator assumes, notes it, and leaves decisions that are yours alone.
// A step that ends with something only you may do (`check`, classifyBurnStep)
// gets a few lines on how far to take it, and what to leave for you.
export function burnBrief(
  step: Pick<NextStep, 'title' | 'detail' | 'size'>,
  worker: Pick<Worker, 'name'>,
  index: number,
  total: number,
  check?: Pick<BurnStepCheck, 'risks'>
): string {
  const held = check?.risks.length ? check.risks : []
  return [
    `Next step: ${step.title}`,
    step.detail?.trim() ?? '',
    '',
    `Burn mode, step ${index} of ${total}: the user started burn mode to use their spare plan usage on the Next steps list while they're away. Take this step to "ready for review" on your own:`,
    `- Worker: ${worker.name} (chosen by the user for burn mode). Hand it these burn-mode rules too.`,
    '- Don\'t ask the user anything: questions are switched off in burn mode. Make sensible, low-risk assumptions and list them under "Assumptions" in the report.',
    `- ${AWAY_QUALITY_BAR}`,
    "- Don't commit, push, tag, merge, rebase, release, deploy, publish, post, send emails or messages, spend money or delete data. Leave every change uncommitted for the user to review; Evani.App blocks those commands while burn mode is on.",
    "- If the step names a decision only the user can make, don't make it: do the parts that don't depend on it, or stop.",
    '- Finish the work and run the real checks (tests, type-checker, build) before reporting. Keep the report short.',
    ...(held.length
      ? [
          '',
          `This step ends with something only the user may do (${held.map((k) => BURN_HOLD_WORDS[k]).join(', ')}). Take it only as far as "completed and ready for review", never further:`,
          ...held.map((k) => `- ${HOLD_RULES[k]}`),
          "- In the report, say exactly what's left for the user to do once they've reviewed it (the command or button, if there is one)."
        ]
      : []),
    '',
    `End your final reply with one line: "${BURN_MARK} ready for review", or "${BURN_MARK} needs you: <one plain sentence why>" if it truly can't go on without the user.`
  ]
    .filter((line, i) => i !== 1 || line)
    .join('\n')
}

export type BurnReplyOutcome = 'ready' | 'needs-you' | 'unknown'

// The orchestrator's "BURN: ready for review" / "BURN: needs you: <why>" line (the last one counts).
export function parseBurnResult(reply: string | null | undefined): { outcome: BurnReplyOutcome; why?: string } {
  const lines = String(reply ?? '')
    .split(/\r?\n/)
    .map((l) => l.replace(/[*_`>]/g, '').replace(/^[-•\s]+/, '').trim())
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^["“]?burn:\s*(ready(?: for review)?|needs you|needs the user)\b\s*[:\-–—]?\s*(.*?)["”]?$/i.exec(lines[i])
    if (!m) continue
    if (/^ready/i.test(m[1])) return { outcome: 'ready' }
    const why = m[2].trim()
    return { outcome: 'needs-you', ...(why ? { why } : {}) }
  }
  return { outcome: 'unknown' }
}

// ---- What's blocked while a project burns (burnBlock.ts) ----

export { burnCommandBlock, burnDenyReason, burnToolBlock, isLocalUrl, isOutwardScript, type BurnBlock, type BurnBlockKind, type BurnToolContext } from './burnBlock'

// ---- The run, as the window shows it ----

// paused: you pressed Pause (the project's work is paused with it, workPause.ts); Resume carries on.
export type BurnPhase = 'running' | 'stopping' | 'paused' | 'ended'

//   done        the list ran out
//   stopped     you pressed Stop (after the current step)
//   stopped-now you pressed Stop now (the current step was stopped)
//   usage       the session or week reached the auto-pause level
//   reset       the usage window reset: normal work carries on
//   paused      Evani.App paused this project's work (an update, or the usage pause)
//   restart     Evani.App closed while it ran
//   error       Claude couldn't be started
export type BurnEndReason = 'done' | 'stopped' | 'stopped-now' | 'usage' | 'reset' | 'paused' | 'restart' | 'error'

//   ready      finished: ready for review (its threads have Ready for review cards)
//   needs-you  it can't go on without you; back in the Next steps list
//   failed     the work failed or ended early; back in the list
//   stopped    you stopped it
//   paused     paused by Evani.App (it carries on when the pause ends)
//   unfinished still running when the burn ended (it finishes as normal work)
export type BurnOutcome = 'ready' | 'needs-you' | 'failed' | 'stopped' | 'paused' | 'unfinished'

export interface BurnThread {
  id: string // Claude Code's agent id (Threads)
  task: string
  ok: boolean // finished with a report
}

export interface BurnStepResult {
  stepId: string
  title: string
  worker: string // e.g. "opus-high"
  workerWhy?: string
  startedAt: number
  endedAt?: number
  outcome?: BurnOutcome
  why?: string // needs-you / failed: in plain words
  threads: BurnThread[]
  files: string[] // changed by its threads (relative to the project when inside it)
  assumptions: string[] // questions it would have asked you (questions are off)
  heldBack?: string // "Left for you: deploying it." (the step ends with something only you may do)
}

export interface BurnBlocked {
  at: number
  agent: string // 'orchestrator' or a thread's agent id
  kind: BurnBlockKind
  what: string
  detail?: string // the command, clipped
  step?: string // the step's title
}

// resetsAt: unset when the reading has none (no session window started yet).
export interface BurnUsage {
  session?: { percent: number; resetsAt?: number }
  week?: { percent: number; resetsAt?: number }
}

export interface BurnRun {
  id: string
  projectId: string
  account: string // the account whose usage it burns (the project runs on it)
  movedFrom?: string // the account the project was on: you picked another to burn, so it moved
  startedAt: number
  phase: BurnPhase
  threshold: number // the auto-pause level it stops at (% of the session or week)
  windowResetsAt?: number // the session window it was started in ends then
  stopWhy?: BurnEndReason // stopping: why
  pausedFrom?: 'running' | 'stopping' // paused: what it goes back to on Resume
  steps: BurnStepResult[] // in the order they ran; the current one is last
  current?: string // the running step's id
  blocked: BurnBlocked[]
  waiting?: string // why the next step hasn't started yet
  endedAt?: number
  endReason?: BurnEndReason
  uncommitted?: number // files with uncommitted changes in the project at the end
  dismissed?: boolean // you closed the summary
}

export interface BurnView extends BurnRun {
  projectName: string
  remaining: number // runnable steps not started yet
  usage?: BurnUsage
  accountName?: string // "Account 2", when there's more than one account
  movedFromName?: string
}

export interface BurnPreview {
  projectId: string
  projectName: string
  account: string // the account it would burn (the one you picked, else the project's)
  currentAccount: string // the account the project runs on now
  accountLabel?: string // the account's name, when there's more than one
  accounts?: { id: string; label: string; usage?: BurnUsage }[] // to pick from, when there's more than one
  // In order. heldBack: it only goes as far as ready for review ("Left for you: deploying it.").
  runnable: { id: string; title: string; worker: string; workerLabel: string; why?: string; heldBack?: string }[]
  usage?: BurnUsage
  threshold: number
  cantStart?: string // why it can't start right now
}

// ---- Words ----

// "1h 05m", "12m", "40s".
export function burnDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

// "3:20 AM"
export function burnClock(ms: number): string {
  const d = new Date(ms)
  const h = d.getHours()
  return `${h % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
}

// How much of the session is left before burn mode stops (the auto-pause level), or null if unknown.
export function burnHeadroom(usage: BurnUsage | undefined, threshold: number): number | null {
  const parts = [usage?.session?.percent, usage?.week?.percent].filter((p): p is number => typeof p === 'number' && Number.isFinite(p))
  if (!parts.length) return null
  return Math.max(0, Math.round(threshold - Math.max(...parts)))
}

// "Burning: step 3 of 9 — Add tests for the Git tab"
export function burnStatusText(v: Pick<BurnView, 'phase' | 'steps' | 'current' | 'remaining' | 'waiting'>): string {
  const index = v.steps.length
  const total = index + v.remaining
  const current = v.current ? v.steps.find((s) => s.stepId === v.current) : undefined
  if (v.phase === 'paused') return current ? `Paused: step ${index} of ${total} — ${current.title}` : 'Paused'
  if (v.phase === 'stopping') return current ? `Stopping after this step: step ${index} of ${total} — ${current.title}` : 'Stopping…'
  if (current) return `Burning: step ${index} of ${total} — ${current.title}`
  return `Burning: ${v.waiting ?? 'getting the next step ready…'}`
}

// Why it ended, in a sentence.
export function burnEndText(v: Pick<BurnRun, 'endReason' | 'threshold' | 'windowResetsAt'>): string {
  switch (v.endReason) {
    case 'done':
      return 'It worked through every step it could.'
    case 'stopped':
      return 'You stopped it.'
    case 'stopped-now':
      return 'You stopped it straight away.'
    case 'usage':
      return `Usage reached ${v.threshold}%, the level where Evani.App pauses work, so it stopped.`
    case 'reset':
      return `The usage window reset${v.windowResetsAt ? ` at ${burnClock(v.windowResetsAt)}` : ''}, so it stopped and normal work carries on.`
    case 'paused':
      return 'Evani.App paused the work in this project, so it stopped.'
    case 'restart':
      return 'Evani.App closed while it was running.'
    case 'error':
      return "Claude couldn't be started for this project, so it stopped."
    default:
      return ''
  }
}

// "3 ready for review (1 with a last part left for you), 1 needs you"
export function burnTally(v: Pick<BurnRun, 'steps'>): string {
  const count = (o: BurnOutcome) => v.steps.filter((s) => s.outcome === o).length
  const held = v.steps.filter((s) => s.outcome === 'ready' && s.heldBack).length
  const parts = [
    `${count('ready')} ready for review${held ? ` (${held} with a last part left for you)` : ''}`,
    count('needs-you') && `${count('needs-you')} need${count('needs-you') === 1 ? 's' : ''} you`,
    count('failed') && `${count('failed')} didn't finish`,
    (count('stopped') + count('paused') + count('unfinished')) && `${count('stopped') + count('paused') + count('unfinished')} cut short`
  ].filter(Boolean)
  return parts.join(', ')
}
