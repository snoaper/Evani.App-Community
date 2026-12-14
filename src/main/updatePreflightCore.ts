// Restart & update's pre-flight: before Evani.App closes, a quick check that the
// folder it is about to build from builds at all, while everything keeps running.
//
// The check is the project's own type check (tsc --noEmit -p tsconfig.json, about
// 7 s on this repo; it writes nothing). It covers every file the app build
// bundles (src/ and the build config): syntax errors, missing files or exports,
// and type errors. A half-finished edit (e.g. an unterminated string) fails it.
//
//   pass     -> the update goes ahead as before (running workers pause at a safe point)
//   unknown  -> the check couldn't run (no TypeScript, it timed out): as before, the
//               updater's own build and rollback stay the safety net
//   fail     -> nothing closes. The broken files are matched to the running jobs that
//               edited them (following a worker's hand-over to the fresh one):
//                 owners found -> "Waiting for unfinished work before updating" card;
//                                 re-checked as each finishes, then the normal
//                                 Restart now / Later card asks once more
//                 none         -> "The update can't start yet" card: ask the
//                                 orchestrator to fix it, Update anyway, or Cancel
//
// Never forever: after CAP_MS of waiting it asks again (Keep waiting / Update anyway /
// Cancel). "Update anyway" is always on the card; the updater's rollback stays.
//
// Pure: no Electron, no processes (tests/update-preflight.test.mjs). updateWait.ts wires it.

import path from 'node:path'
import type { AskOriginal } from '../shared/askUser'
import { isVisibleText } from '../shared/cardContract'
import type { RestartRequest } from '../shared/types'

export const CAP_MS = 2 * 60 * 60_000 // ask again after 2 hours of waiting
export const TICK_MS = 15_000 // how often the wait looks at the jobs
export const RECHECK_MS = 5 * 60_000 // with nobody working on it: re-check at most this often (unless work changed)
export const FIX_GRACE_MS = 2 * 60_000 // after asking the orchestrator to fix it: give it time to start

export const WAIT_DONE = "Update when they're done"
export const UPDATE_ANYWAY = 'Update anyway'
export const CANCEL = 'Cancel'
export const ASK_FIX = 'Ask the orchestrator to fix it'
export const KEEP_WAITING = 'Keep waiting'

// ---- The check's result ----

export interface TscError {
  file: string // as tsc printed it: relative to the folder, forward slashes
  line: number
  code: string // e.g. TS1002
  message: string
}

export interface PreflightResult {
  status: 'pass' | 'fail' | 'unknown'
  ms: number
  errors: TscError[]
  files: string[] // the files with errors, once each, in order
  detail?: string // why it is 'unknown'
}

const TSC_LINE = /^(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/

export function parseTscOutput(text: string): TscError[] {
  const out: TscError[] = []
  for (const raw of text.split(/\r?\n/)) {
    const m = TSC_LINE.exec(raw.trim())
    if (m) out.push({ file: m[1].replace(/\\/g, '/'), line: Number(m[2]), code: m[3], message: m[4].trim() })
  }
  return out
}

// From the check's process: exit code, what it printed, and whether it ran at all.
export function preflightFromRun(r: { code: number | null; output: string; ms: number; timedOut?: boolean; error?: string }): PreflightResult {
  const base = { ms: r.ms, errors: [] as TscError[], files: [] as string[] }
  if (r.error) return { ...base, status: 'unknown', detail: r.error }
  if (r.timedOut) return { ...base, status: 'unknown', detail: 'the check took too long' }
  if (r.code === 0) return { ...base, status: 'pass' }
  const errors = parseTscOutput(r.output)
  // A failure that names no file isn't a broken file (e.g. tsc itself is missing or crashed).
  if (!errors.length) return { ...base, status: 'unknown', detail: (r.output.trim().split(/\r?\n/).pop() || `exit code ${r.code}`).slice(0, 200) }
  return { ...base, status: 'fail', errors, files: [...new Set(errors.map((e) => e.file))] }
}

// ---- Who owns the broken files ----

export interface JobFacts {
  projectId: string
  agentId: string
  label: string // the job's task, as Threads shows it
  startedAt?: number
  endedAt?: number
  paused?: boolean
  continues?: string // the run it carries on (src/shared/threadChain.ts)
  files?: string[] // full paths it wrote or edited
}

export interface Owner {
  projectId: string
  agentId: string
  label: string
  paused: boolean
  files: string[] // the broken files it edited (relative); empty when only a likely owner
}

export interface Ownership {
  owners: Owner[]
  direct: boolean // the owners edited the broken files themselves (else: running jobs editing this folder)
  unowned: string[] // broken files no running job edited
}

const keyOf = (file: string, platform: NodeJS.Platform) => {
  const p = path.resolve(file)
  return platform === 'win32' ? p.toLowerCase() : p
}

const unfinished = (j: JobFacts) => !j.endedAt

// The job that carries this one on now (a hand-over's fresh worker), else itself.
function latestOf(job: JobFacts, next: Map<string, JobFacts>): JobFacts {
  let at = job
  const seen = new Set<string>([at.agentId])
  for (let n = next.get(at.agentId); n && !seen.has(n.agentId); n = next.get(at.agentId)) {
    seen.add(n.agentId)
    at = n
  }
  return at
}

export function ownersOf(o: { files: readonly string[]; repo: string; jobs: readonly JobFacts[]; platform?: NodeJS.Platform }): Ownership {
  const platform = o.platform ?? process.platform
  const next = new Map<string, JobFacts>()
  for (const j of o.jobs) if (j.continues) next.set(j.continues, j)
  const byOwner = new Map<string, Owner>()
  const unowned: string[] = []
  for (const rel of o.files) {
    const key = keyOf(path.resolve(o.repo, rel), platform)
    let owned = false
    for (const j of o.jobs) {
      if (!(j.files ?? []).some((f) => keyOf(f, platform) === key)) continue
      const now = latestOf(j, next)
      if (!unfinished(now)) continue
      owned = true
      const id = `${now.projectId}:${now.agentId}`
      const owner = byOwner.get(id) ?? { projectId: now.projectId, agentId: now.agentId, label: now.label, paused: !!now.paused, files: [] }
      if (!owner.files.includes(rel)) owner.files.push(rel)
      byOwner.set(id, owner)
    }
    if (!owned) unowned.push(rel)
  }
  if (byOwner.size) return { owners: [...byOwner.values()], direct: true, unowned }
  // Nobody edited the broken files themselves, but running jobs are changing this folder
  // (e.g. a renamed export breaks another file): they are the likely owners.
  const repoKey = keyOf(o.repo, platform) + (platform === 'win32' ? '\\' : path.sep)
  const likely = o.jobs.filter((j) => unfinished(j) && !next.has(j.agentId) && (j.files ?? []).some((f) => keyOf(f, platform).startsWith(repoKey)))
  return { owners: likely.map((j) => ({ projectId: j.projectId, agentId: j.agentId, label: j.label, paused: !!j.paused, files: [] })), direct: false, unowned }
}

// Are any of these owners still at work (not finished; a paused one is unfinished too)?
export function ownersRunning(owners: readonly Owner[], jobs: readonly JobFacts[]): Owner[] {
  const next = new Map<string, JobFacts>()
  for (const j of jobs) if (j.continues) next.set(j.continues, j)
  return owners.filter((o) => {
    const job = jobs.find((j) => j.agentId === o.agentId && j.projectId === o.projectId)
    if (!job) return false
    return unfinished(latestOf(job, next))
  })
}

// ---- The decision ----

export type GateDecision = 'go' | 'wait' | 'stuck'

export function gateDecision(result: PreflightResult, ownership: Ownership | null): GateDecision {
  if (result.status !== 'fail') return 'go'
  return ownership?.owners.length ? 'wait' : 'stuck'
}

// ---- Plain words ----

const quote = (s: string, max = 70) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return `“${t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t}”`
}
const listWords = (items: readonly string[]) =>
  items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
export const jobNames = (owners: readonly Owner[], max = 3): string => {
  const names = owners.slice(0, max).map((o) => quote(o.label))
  if (owners.length > max) names.push(`${owners.length - max} more`)
  return listWords(names)
}
const shortFile = (f: string) => f.split('/').pop() || f
export const fileNames = (files: readonly string[], max = 4): string => {
  const names = [...new Set(files.map(shortFile))]
  return listWords(names.length > max ? [...names.slice(0, max), `${names.length - max} more`] : names)
}

export type WaitMode = 'wait' | 'stuck' | 'capped'

// The card's face never names a file (cardContract.ts): it says how many, and the names go under Details.
const someFiles = (files: readonly string[]): { words: string; one: boolean } => {
  const n = new Set(files.map(shortFile)).size
  return n === 1 ? { words: 'One of the files it needs', one: true } : { words: n > 1 ? `${n} of the files it needs` : 'Some files it needs', one: false }
}
// The jobs as the face names them: their titles, unless a title is technical ("a running job" then).
const jobFace = (owners: readonly Owner[], max = 3): string => {
  const plain = owners.filter((o) => isVisibleText(o.label))
  if (!plain.length) return owners.length === 1 ? 'a running job' : `${owners.length} running jobs`
  const names = plain.slice(0, max).map((o) => quote(o.label))
  const rest = owners.length - names.length
  if (rest > 0) names.push(`${rest} more`)
  return listWords(names)
}
const waitDetails = (owners: readonly Owner[], files: readonly string[]): string =>
  [owners.length ? `Jobs: ${owners.map((o) => o.label).join('; ')}` : '', files.length ? `Files: ${[...new Set(files)].join(', ')}` : ''].filter(Boolean).join('\n')

export function waitWords(o: { mode: WaitMode; owners: readonly Owner[]; files: readonly string[]; waitedMs?: number }): AskOriginal & { options: string[] } {
  const paused = o.owners.some((x) => x.paused)
  const pausedNote = paused ? (o.owners.length === 1 ? ' It is paused: resume it so it can finish.' : ' One of them is paused: resume it so it can finish.') : ''
  const job = o.owners.length === 1 ? 'job' : 'jobs'
  const details = waitDetails(o.owners, o.files)
  const context = details ? { context: details } : {}
  const files = someFiles(o.files)
  const named = o.files.length ? ' Their names are under Details.' : ''
  if (o.mode === 'stuck') {
    return {
      question: "The update can't start yet",
      reason: `${files.words} ${files.one ? "doesn't" : "don't"} build, and no running job is working on ${files.one ? 'it' : 'them'}.${named}`,
      impact: 'Nothing has closed. Once they are fixed, Evani.App asks you again.',
      options: [ASK_FIX, UPDATE_ANYWAY, CANCEL],
      ...context
    }
  }
  if (o.mode === 'capped') {
    const hours = Math.max(1, Math.round((o.waitedMs ?? CAP_MS) / 3_600_000))
    return {
      question: `Still waiting for unfinished work after ${hours} hour${hours === 1 ? '' : 's'}`,
      reason: o.owners.length
        ? `${jobFace(o.owners)} ${o.owners.length === 1 ? "hasn't" : "haven't"} finished, so the update hasn't started.${pausedNote}`
        : `${files.words} still ${files.one ? "doesn't" : "don't"} build.${named}`,
      impact: 'Nothing has closed. Updating anyway may fail; Evani.App then goes back to the version you have now.',
      options: [KEEP_WAITING, UPDATE_ANYWAY, CANCEL],
      ...context
    }
  }
  return {
    question: 'Waiting for unfinished work before updating',
    reason: `The ${job} ${jobFace(o.owners)} ${o.owners.length === 1 ? 'is' : 'are'} still changing files the update needs, so updating now would fail.${pausedNote}`,
    impact: "Nothing has closed. Evani.App asks you once more when they're done.",
    options: [WAIT_DONE, UPDATE_ANYWAY, CANCEL],
    ...context
  }
}

// The first few errors, for the orchestrator (it can act on them; the user never sees these).
export function errorLines(errors: readonly TscError[], max = 8): string {
  const lines = errors.slice(0, max).map((e) => `  ${e.file}:${e.line} ${e.code} ${e.message}`.slice(0, 220))
  if (errors.length > max) lines.push(`  …and ${errors.length - max} more`)
  return lines.join('\n')
}

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`

// What restart_and_update replies (and what the orchestrator is told when a later
// Restart now finds the folder broken).
export function waitToolText(o: { decision: Exclude<GateDecision, 'go'>; ownership: Ownership | null; result: PreflightResult }): string {
  const head =
    `Restart & update is WAITING: a quick pre-flight check of this folder (tsc --noEmit, ${secs(o.result.ms)}) failed, so Evani.App did NOT ask the user to restart and nothing closed.\n` +
    `Failing (${o.result.errors.length} error${o.result.errors.length === 1 ? '' : 's'} in ${o.result.files.length} file${o.result.files.length === 1 ? '' : 's'}):\n${errorLines(o.result.errors)}\n`
  if (o.decision === 'wait') {
    const owners = o.ownership!.owners
    const who = owners.map((x) => `  ${x.label} (agent ${x.agentId}${x.paused ? ', paused' : ''})${x.files.length ? `: ${x.files.join(', ')}` : ''}`).join('\n')
    return (
      head +
      `${o.ownership!.direct ? 'Waiting for these running workers, which edited the failing files' : 'No running worker edited the failing files, but these running workers are changing this folder, so Evani.App waits for them'}:\n${who}\n` +
      'Evani.App re-checks as they finish; once the check passes it asks the user with the normal Restart now / Later card. The user sees a ' +
      `"Waiting for unfinished work before updating" card (${WAIT_DONE} / ${UPDATE_ANYWAY} / ${CANCEL}). ` +
      'Do not call restart_and_update again for this. End your reply with one plain line saying the update waits for that work to finish.'
    )
  }
  return (
    head +
    'No running worker owns these files. Fix them yourself or hand them to a worker; Evani.App re-checks as work finishes and, once the check passes, asks the user ' +
    `with the normal Restart now / Later card. The user sees a "The update can't start yet" card (${ASK_FIX} / ${UPDATE_ANYWAY} / ${CANCEL}). ` +
    'End your reply with one plain line saying the update waits until those files are fixed.'
  )
}

// What the orchestrator gets when the user picks "Ask the orchestrator to fix it".
export function fixRequestText(result: PreflightResult): string {
  return (
    '[From Evani.App] Restart & update is waiting: the pre-flight check (tsc --noEmit) of this folder fails, and no running worker owns the failing files. ' +
    'The user asked you to fix them (yourself or with a worker). Once the check passes, Evani.App asks the user to restart by itself; do not call restart_and_update.\n' +
    errorLines(result.errors, 15)
  )
}

// ---- The wait ----

export interface WaitCard {
  key: string
  projectId: string
  original: AskOriginal & { options: string[] }
}

export interface UpdateWaitDeps {
  check(): Promise<PreflightResult>
  repo(): string
  jobs(): JobFacts[]
  busy(): string[] // projects whose orchestrator is mid-turn (a change there may fix things)
  // Where the cards go when the request names no project (Evani.App's own project), or null.
  home(): string | null
  raise(card: WaitCard): boolean
  settle(key: string, why: string): void
  askRestart(request: RestartRequest): void // the normal Restart now / Later card (and the confirm window)
  startAnyway(request: RestartRequest): Promise<void> // the update itself, without this gate
  tell(projectId: string, text: string): void // to the orchestrator
  notice(projectId: string, text: string): void // a plain line in the chat
  log(line: string): void
  now(): number
  every(ms: number, fn: () => void): () => void
}

export interface WaitState {
  request: RestartRequest
  projectId: string | null
  mode: WaitMode
  since: number
  owners: Owner[]
  direct: boolean
  result: PreflightResult
  card: string | null // the card waiting for an answer, if any
  fixingSince: number | null
  lastCheck: number
  signature: string
}

export type GateAnswer =
  | { go: true; result: PreflightResult }
  | { go: false; decision: Exclude<GateDecision, 'go'>; toolText: string; userText: string; result: PreflightResult; owners: Owner[] }

export function userWaitText(decision: Exclude<GateDecision, 'go'>, owners: readonly Owner[], files: readonly string[]): string {
  return decision === 'wait'
    ? `Not yet: ${jobFace(owners)} ${owners.length === 1 ? 'is' : 'are'} still changing files the update needs. Evani.App waits for ${owners.length === 1 ? 'it' : 'them'} and asks you again; the card in the chat lets you update anyway.`
    : `Not yet: ${someFiles(files).words.toLowerCase()} ${someFiles(files).one ? "doesn't" : "don't"} build, and no running job is working on ${someFiles(files).one ? 'it' : 'them'}. The card in the chat lets you ask for a fix or update anyway.`
}

export function createUpdateWait(deps: UpdateWaitDeps) {
  let state: WaitState | null = null
  let stopTicks: (() => void) | null = null
  let checking: Promise<PreflightResult> | null = null
  let seq = 0

  const signature = () => {
    const running = deps.jobs().filter(unfinished).map((j) => `${j.projectId}:${j.agentId}`).sort()
    return `${running.join(',')}|${[...deps.busy()].sort().join(',')}`
  }

  // One check at a time: a second caller shares the one running.
  function check(): Promise<PreflightResult> {
    if (!checking) {
      checking = deps
        .check()
        .catch((e): PreflightResult => ({ status: 'unknown', ms: 0, errors: [], files: [], detail: (e as Error).message }))
        .finally(() => (checking = null))
    }
    return checking
  }

  function raise(mode: WaitMode): void {
    if (!state) return
    if (state.card) deps.settle(state.card, 'Replaced by a newer card.')
    state.card = null
    state.mode = mode
    if (!state.projectId) return
    const key = `updatewait:${state.projectId}:${deps.now()}:${++seq}`
    const ok = deps.raise({ key, projectId: state.projectId, original: waitWords({ mode, owners: state.owners, files: state.result.files, waitedMs: deps.now() - state.since }) })
    if (ok) state.card = key
  }

  function stop(why: string): void {
    if (state?.card) deps.settle(state.card, why)
    state = null
    stopTicks?.()
    stopTicks = null
  }

  function ownership(result: PreflightResult): Ownership {
    return ownersOf({ files: result.files, repo: deps.repo(), jobs: deps.jobs() })
  }

  // Before the update: go, or wait (and the card says why).
  async function gate(request: RestartRequest): Promise<GateAnswer> {
    const result = await check()
    deps.log(`[update] Pre-flight check: ${result.status} in ${secs(result.ms)}${result.detail ? ` (${result.detail})` : ''}${result.files.length ? `: ${result.files.join(', ')}` : ''}`)
    if (result.status !== 'fail') {
      // A wait under way is over: this one goes ahead.
      if (state) stop('The check passes now, so the update went ahead.')
      return { go: true, result }
    }
    const own = ownership(result)
    const decision = gateDecision(result, own) as Exclude<GateDecision, 'go'>
    const projectId = request.projectId ?? state?.projectId ?? deps.home()
    const fresh = !state
    if (state) {
      // Asked again while waiting: the newer request is the one to ask about later.
      state.request = { ...request, projectId: projectId ?? undefined }
      state.result = result
      state.owners = own.owners
      state.direct = own.direct
    } else {
      state = {
        request: { ...request, ...(projectId ? { projectId } : {}) },
        projectId,
        mode: decision,
        since: deps.now(),
        owners: own.owners,
        direct: own.direct,
        result,
        card: null,
        fixingSince: null,
        lastCheck: deps.now(),
        signature: signature()
      }
      stopTicks = deps.every(TICK_MS, () => void tick())
    }
    // A fresh wait, or one whose card was answered: the card (with Update anyway) is back.
    if (fresh || !state.card || state.mode !== decision) raise(decision)
    return {
      go: false,
      decision,
      toolText: waitToolText({ decision, ownership: own, result }),
      userText: userWaitText(decision, own.owners, result.files),
      result,
      owners: own.owners
    }
  }

  let ticking = false
  async function tick(): Promise<void> {
    if (!state || ticking) return
    ticking = true
    try {
      const s = state
      const now = deps.now()
      if (s.mode !== 'capped' && now - s.since >= CAP_MS) {
        raise('capped')
        return
      }
      const jobs = deps.jobs()
      if (ownersRunning(s.owners, jobs).length) return
      const sig = signature()
      if (s.fixingSince !== null && now - s.fixingSince < FIX_GRACE_MS && sig === s.signature) return
      // Nobody we wait for is working: check again when work changed, else now and then.
      const due = s.mode === 'wait' || sig !== s.signature || now - s.lastCheck >= RECHECK_MS
      if (!due) return
      s.signature = sig
      s.lastCheck = now
      const result = await check()
      if (state !== s) return
      deps.log(`[update] Pre-flight re-check: ${result.status} in ${secs(result.ms)}`)
      if (result.status !== 'fail') {
        const request = s.request
        stop('The unfinished work is done and the check passes.')
        deps.askRestart(request)
        return
      }
      const own = ownership(result)
      s.result = result
      s.owners = own.owners
      s.direct = own.direct
      if (own.owners.length) {
        // Someone is (now) working on it. Only a card nobody answered yet is swapped.
        if (s.mode === 'stuck' && s.card) raise('wait')
        else if (s.mode !== 'capped') s.mode = 'wait'
        return
      }
      if (s.fixingSince !== null && deps.now() - s.fixingSince < FIX_GRACE_MS) return
      if (s.mode !== 'stuck') {
        s.fixingSince = null
        raise('stuck')
      }
    } finally {
      ticking = false
    }
  }

  // The answer on one of the wait's cards. False: that card isn't waiting any more.
  async function answer(key: string, choice: string): Promise<boolean> {
    const s = state
    if (!s || s.card !== key) return false
    s.card = null
    if (choice === UPDATE_ANYWAY) {
      const request = s.request
      stop('You chose Update anyway.')
      if (request.projectId) deps.tell(request.projectId, '[From Evani.App] The user chose Update anyway on the waiting card. Evani.App is pausing work and restarting despite the failing check; if the build fails it rolls back.')
      // Not awaited: the pause and the restart take a while, and the card's answer is done.
      void Promise.resolve()
        .then(() => deps.startAnyway(request))
        .catch(() => {})
      return true
    }
    if (choice === CANCEL) {
      const projectId = s.projectId
      stop('You cancelled the update.')
      if (projectId) deps.tell(projectId, '[From Evani.App] The user cancelled the waiting Restart & update. Nothing was restarted. Carry on, and ask again when the work is finished.')
      return true
    }
    if (choice === ASK_FIX) {
      s.fixingSince = deps.now()
      s.signature = signature()
      if (s.projectId) {
        deps.tell(s.projectId, fixRequestText(s.result))
        deps.notice(s.projectId, 'The orchestrator was asked to fix the files the update needs. Evani.App asks you again once they build.')
      }
      return true
    }
    // Update when they're done / Keep waiting (and anything else): carry on waiting.
    if (choice === KEEP_WAITING || s.mode === 'capped') {
      s.since = deps.now()
      s.mode = s.owners.length ? 'wait' : 'stuck'
    }
    if (s.projectId) deps.notice(s.projectId, s.owners.length ? `Restart & update waits for ${jobFace(s.owners)}, then asks you once more.` : 'Restart & update waits until the files it needs build, then asks you once more.')
    return true
  }

  return {
    gate,
    tick,
    answer,
    cancel: (why = 'The update was cancelled.') => stop(why),
    state: (): WaitState | null => state,
    waiting: (): boolean => !!state
  }
}
