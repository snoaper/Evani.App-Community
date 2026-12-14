// runModel's rules (runModel.ts wires them in): which engine runs one of Evani.App's small helper
// calls (the prompt engineer, Next steps review, project map, queued-message check, mail assist,
// describe, asset briefs, ask-card rewrites, App Studio and update summaries, voice, the QQloop
// reviewer), which model a tier means there, and how a helper's `claude -p` call reads on Codex.
//
// The engines, in order:
//   own     the project runs on a model of the user's own (Project.chatProvider; src/shared/ownModel.ts):
//           always there, never anywhere else (claude.ts ownModelHelper says when it can't)
//   claude  a Claude account: the call runs exactly as it always has (claude.ts runClaude)
//   codex   no Claude account, and a ChatGPT sign-in: `codex exec` with the Codex workers' guards,
//           read-only and with no saved session (runModel.ts)
// Nothing ever moves to Claude silently: with no engine that can run it, the caller gets a plain
// refusal it shows as it shows any helper error.
//
// A helper keeps building its Claude call as before; on Codex the same call is read for its system
// text, its request (stdin, plain or stream-json with pictures), its JSON schema, its model (the
// tier) and effort, its output format and its tools (helperPlan). The answer comes back shaped as
// Claude's output, so every caller reads it unchanged (claudeShapedReply), with no Claude token
// counts: the Costs tab never prices a Codex run at Claude's rates.
//
// No Electron here: tests run it in Node (tests/runModel.test.mjs).

import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import type { EngineerRoute } from '../shared/promptEngineerRoute'
import { codexCapacityFailure, codexOwnerOnCredits, codexUsageNeedsRefresh } from '../shared/codexUsage'
import type { CodexModel } from '../shared/providers'
import { codexWorkerModels, defaultCodexModel } from '../shared/providers'
import type { ProviderModelGroup } from '../shared/providerModelSettings'
import { accountModelToggles, automaticModels, currentList, currentToggles, modelEffortOn, modelAllowed, allowedModelEffort, type ModelToggles } from '../shared/modelToggles'
import type { CatalogList } from '../shared/modelCatalog'
import { modelLadder, runOnLadder, unreachableReply, type LadderChoice } from '../shared/modelLadder'
import { labelOf, rankAccounts, usable, whyNotUsable, type AccountReading } from '../shared/accountPolicy'
import { codexExecArgs, runCodexExec, type CodexRunResult } from './codexRunCore'
import { codexExecEvents } from '../shared/engineTiming'
import { applyEngineEvent, emptyUsage, newEngineState, splitJob, type JobRecord } from '../shared/timeSplit'

// ---- Tiers ----

export type ModelTier = 'cheap' | 'standard' | 'strong'

// A Claude model (alias or full id) as a tier: Haiku is cheap, Opus strong, the rest (Sonnet) standard.
export function tierOfClaudeModel(model: string | null | undefined): ModelTier {
  const m = String(model ?? '').toLowerCase()
  if (/haiku/.test(m)) return 'cheap'
  if (/opus/.test(m)) return 'strong'
  return 'standard'
}

// The small models of a Codex account ("gpt-6-mini", "…-nano", "…-spark"), for cheap helpers.
const SMALL_CODEX = /(^|[-_.])(mini|nano|small|lite|spark|flash)($|[-_.])/i

// The Codex model a tier runs on: cheap takes the account's newest small model when it has one;
// otherwise (and for standard and strong) the model Codex workers use (its newest Astra, else its
// newest). Never a model switched off in Settings › Models. Undefined: none can be used.
export function codexModelForTier(models: readonly CodexModel[] | null | undefined, tier: ModelTier, offModels: readonly string[] = []): CodexModel | undefined {
  const ok = automaticModels(codexWorkerModels(models)).filter((m) => !offModels.includes(m.id))
  if (tier === 'cheap') {
    const small = ok.find((m) => SMALL_CODEX.test(m.id))
    if (small) return small
  }
  return defaultCodexModel(ok)
}

const EFFORT_LADDER = ['minimal', 'low', 'medium', 'high', 'xhigh']
const TIER_EFFORT: Record<ModelTier, string> = { cheap: 'low', standard: 'medium', strong: 'high' }

// Codex's reasoning effort: the helper's own (--effort) or its tier's, else the nearest lower one the
// model takes and Settings › Models allows. Undefined: leave it to the model.
export function codexEffortForTier(tier: ModelTier, model: CodexModel, asked?: string | null, offEfforts: readonly string[] = []): string | undefined {
  const want = String(asked ?? '').toLowerCase() === 'max' ? 'xhigh' : String(asked ?? '').toLowerCase() || TIER_EFFORT[tier]
  const takes = (e: string) => (!model.efforts?.length || model.efforts.includes(e)) && !offEfforts.includes(e) && modelEffortOn(currentToggles(), model.id, e)
  for (let i = EFFORT_LADDER.indexOf(want); i >= 0; i--) if (takes(EFFORT_LADDER[i])) return EFFORT_LADDER[i]
  return undefined
}

// ---- A helper's Claude call, as Codex reads it ----

export interface HelperImage {
  mediaType: string
  data: string // base64
}

export interface HelperPlan {
  model?: string // an exact preselected model, never silently mapped to a tier
  system: string | null
  prompt: string
  images: HelperImage[]
  schema: unknown | null
  tier: ModelTier
  effort: string | null
  output: 'text' | 'json' | 'stream-json'
  // none: words only (`--tools ""`); read: it reads the project (Read, Grep, Glob); work: it would change things.
  tools: 'none' | 'read' | 'work'
}

const READ_TOOLS = new Set(['read', 'grep', 'glob', 'ls'])
// Flags that take no value (the rest that this file reads take one, or several for the tool lists).
const SWITCHES = new Set(['-p', '--print', '--safe-mode', '--restricted', '--no-session-persistence', '--verbose', '--strict-mcp-config', '--include-partial-messages'])
const LISTS = new Set(['--tools', '--allowedTools', '--allowed-tools'])

export function helperPlan(args: readonly string[], input = ''): HelperPlan {
  const values = new Map<string, string>()
  const tools: string[] = []
  let toolsGiven = false
  const system: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const eq = a.startsWith('--') ? a.indexOf('=') : -1
    const flag = eq > 0 ? a.slice(0, eq) : a
    if (SWITCHES.has(flag) || !flag.startsWith('-')) continue
    if (LISTS.has(flag)) {
      if (flag === '--tools') toolsGiven = true
      const take = (v: string) => {
        if (flag === '--tools') tools.push(...v.split(/[\s,]+/).filter(Boolean))
      }
      if (eq > 0) take(a.slice(eq + 1))
      else while (i + 1 < args.length && !args[i + 1].startsWith('-')) take(args[++i])
      continue
    }
    const v = eq > 0 ? a.slice(eq + 1) : args[++i]
    if (v === undefined) break
    if (flag === '--system-prompt' || flag === '--append-system-prompt') system.push(v)
    else values.set(flag, v)
  }
  let schema: unknown = null
  if (values.has('--json-schema')) {
    try {
      schema = JSON.parse(values.get('--json-schema') as string)
    } catch {
      schema = null
    }
  }
  const out = values.get('--output-format')
  const toolKind: HelperPlan['tools'] = !toolsGiven ? 'work' : !tools.length ? 'none' : tools.every((t) => READ_TOOLS.has(t.toLowerCase())) ? 'read' : 'work'
  const read = values.get('--input-format') === 'stream-json' ? readStreamInput(input) : { prompt: input, images: [] }
  return {
    system: system.length ? system.join('\n\n') : null,
    prompt: read.prompt,
    images: read.images,
    schema,
    tier: tierOfClaudeModel(values.get('--model')),
    effort: values.get('--effort') ?? null,
    output: out === 'json' ? 'json' : out === 'stream-json' ? 'stream-json' : 'text',
    tools: toolKind
  }
}

// The user messages of a stream-json stdin: their text, and their pictures.
function readStreamInput(input: string): { prompt: string; images: HelperImage[] } {
  const texts: string[] = []
  const images: HelperImage[] = []
  for (const line of input.split(/\r?\n/)) {
    if (!line.trim()) continue
    let m: any
    try {
      m = JSON.parse(line)
    } catch {
      texts.push(line)
      continue
    }
    const content = m?.message?.content
    if (typeof content === 'string') texts.push(content)
    else if (Array.isArray(content)) {
      for (const c of content) {
        if (c?.type === 'text' && typeof c.text === 'string') texts.push(c.text)
        else if (c?.type === 'image' && c.source?.type === 'base64' && typeof c.source.data === 'string') images.push({ mediaType: String(c.source.media_type || 'image/png'), data: c.source.data })
      }
    }
  }
  return { prompt: texts.join('\n\n'), images }
}

// The picture's file name (Codex takes pictures as files, `-i`).
export const imageFileName = (img: HelperImage, i: number): string => `picture-${i + 1}.${/png/i.test(img.mediaType) ? 'png' : /webp/i.test(img.mediaType) ? 'webp' : /gif/i.test(img.mediaType) ? 'gif' : 'jpg'}`

// What Codex is sent on stdin: the helper's instructions, the shape of the answer, then the request.
export function codexHelperPrompt(plan: Pick<HelperPlan, 'system' | 'prompt' | 'schema' | 'images'>, mode: 'text' | 'read', note?: string): string {
  const how =
    mode === 'text'
      ? 'You are a helper inside Evani.App. Answer the request below in words only: you have no tools, so don’t run commands, read files or edit anything. Everything you need is here.'
      : 'You are a helper inside Evani.App. You may read files in this folder to answer, but never create, change or delete anything, and never run anything that would.'
  return [
    how,
    ...(note ? [note] : []),
    ...(plan.images.length ? [`${plan.images.length === 1 ? 'A picture is' : `${plan.images.length} pictures are`} attached: look at ${plan.images.length === 1 ? 'it' : 'them'}.`] : []),
    ...(plan.system ? ['', '<instructions>', plan.system, '</instructions>'] : []),
    ...(plan.schema ? ['', 'Reply with only one JSON value matching this JSON schema, and no other text:', JSON.stringify(plan.schema)] : []),
    '',
    '<request>',
    plan.prompt,
    '</request>'
  ].join('\n')
}

// A JSON answer inside a reply (fences and words around it allowed); undefined when there's none.
export function jsonIn(text: string): unknown {
  const t = String(text ?? '').trim()
  const tries = [t, t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')]
  const first = t.search(/[[{]/)
  const last = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'))
  if (first >= 0 && last > first) tries.push(t.slice(first, last + 1))
  for (const s of tries) {
    try {
      return JSON.parse(s)
    } catch {
      // The next shape.
    }
  }
  return undefined
}

export interface CodexHelperAnswer {
  text: string
  model: string
  account: string // its label
  usage?: { input: number; cached: number; output: number }
  ms?: number // how long it took ("Where time goes", timeSplit.ts)
  apiMs?: number // of it, the AI working (engineTiming.ts, from Codex's own turn and step events)
  credits?: true // it ran on the account's OpenAI credits (its plan was used up; TOOL-24)
}

// Codex's answer, shaped as the helper's Claude call would have printed it. No `modelUsage` and no
// `total_cost_usd`: Claude's prices never apply (projectCosts.ts recordHelperUsage counts nothing).
export function claudeShapedReply(plan: Pick<HelperPlan, 'output' | 'schema'>, a: CodexHelperAnswer): string {
  if (plan.output === 'text') return a.text
  const structured = plan.schema ? jsonIn(a.text) : undefined
  const result = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: a.text,
    ...(structured !== undefined ? { structured_output: structured } : {}),
    num_turns: 1,
    ...(a.ms !== undefined ? { duration_ms: a.ms } : {}),
    ...(a.apiMs ? { duration_api_ms: a.apiMs } : {}),
    // What it ran on (the Next steps review and asset briefs show it).
    evani_engine: { engine: 'codex', model: a.model, account: a.account, ...(a.usage ? { usage: a.usage } : {}) }
  }
  return plan.output === 'stream-json' ? `${JSON.stringify(result)}\n` : JSON.stringify(result)
}

// The model a reply ran on, for callers that show it: Codex's (Codex runs) or null (Claude's own figures).
export function engineModelOf(result: unknown): string | null {
  const e = (result as { evani_engine?: { engine?: unknown; model?: unknown } } | null)?.evani_engine
  return e && e.engine === 'codex' && typeof e.model === 'string' ? `Codex ${e.model}` : null
}

// ---- Which engine ----

export interface OpenAiHelperAccount extends AccountReading {
  method: 'subscription' | 'api-key'
}

export interface EngineFacts {
  ownModel: boolean // the project runs on a model of the user's own
  // A Claude account: yes (one is signed in), maybe (not known: never checked, or checking), no
  // (Claude Code isn't on this PC, or every account is signed out).
  claude: 'yes' | 'maybe' | 'no'
  // Claude Code is on this PC (else 'no' needs no check).
  claudeInstalled: boolean
  claudeChecked: boolean // its sign-in was read just now (claude auth status)
  openai: OpenAiHelperAccount[]
}

export type EngineChoice =
  | { engine: 'own' }
  | { engine: 'claude' }
  | { engine: 'codex'; account: string; label: string }
  | { check: true } // read Claude's sign-in first, then choose again
  | { refuse: string }

export const NO_AI_ACCOUNT = 'No AI account can do this yet: connect a Claude account or a ChatGPT account in Settings › Accounts, then try again.'
export const CLAUDE_CODE_MISSING =
  'This needs Claude Code on this PC, or a ChatGPT sign-in, and neither is here. Install Claude Code, or connect ChatGPT in Settings › Accounts, then try again.'
export const OPENAI_KEY_ONLY =
  'This needs a Claude account or a ChatGPT sign-in: an OpenAI API key can’t run Evani.App’s helpers yet. Connect one in Settings › Accounts, then try again.'

export const CLAUDE_ONLY_REFUSAL = 'This runs only in your Claude bundle, and no Claude account can take it just now. Try again in a little while.'

export function chooseHelperEngine(f: EngineFacts): EngineChoice {
  if (f.ownModel) return { engine: 'own' }
  if (f.claude === 'yes') return { engine: 'claude' }
  const signIns = f.openai.filter((a) => a.method === 'subscription')
  const ready = rankAccounts(signIns.filter((a) => a.status === 'signed-in' || a.status === 'checking'))
  // Not known whether Claude is signed in, and nothing else to run on: Claude, as it always was.
  if (f.claude === 'maybe' && !ready.length) return { engine: 'claude' }
  // Ask Claude Code before deciding it's not there (its last reading may be old).
  if (!f.claudeChecked && f.claudeInstalled) return { check: true }
  if (f.claude === 'maybe') return { engine: 'claude' }
  const pick = ready[0]
  if (pick) return { engine: 'codex', account: pick.id, label: labelOf(pick) }
  // ChatGPT sign-ins that can't take it now (used up, paused, signed out): why, plainly.
  const blocked = signIns.find((a) => !usable(a) || a.status !== 'signed-in')
  if (blocked) return { refuse: `This can’t run now: there’s no Claude account, and ${whyNotUsable(blocked)}. Try again once it can, or connect another account in Settings › Accounts.` }
  if (f.openai.length) return { refuse: OPENAI_KEY_ONLY }
  // Signed in to Claude, perhaps (the chat runs on its own copy), but helpers need Claude Code itself.
  if (!f.claudeInstalled) return { refuse: CLAUDE_CODE_MISSING }
  return { refuse: NO_AI_ACCOUNT }
}

// ---- One Codex helper run ----

export interface CodexHelperRunDeps {
  start: () => ChildProcess
  input: string
  timeoutMs: number
  killTree: (pid: number) => unknown
  // The guard's watch (codexGuardCore.ts createCodexGuardWatch): a step that ran unchecked ends the run.
  watch?: (ev: any) => string | null
  signal?: AbortSignal
  label?: string // "Codex" in the time-out wording
}

// Run it to the end; resolves with Codex's answer, rejects with a plain reason.
export async function runCodexHelperExec(d: CodexHelperRunDeps): Promise<CodexRunResult & { text: string; modelMs: number }> {
  // Its AI working time, from the same engine-neutral events as a Codex worker (engineTiming.ts).
  const timed: JobRecord = { v: 1, id: 'helper', project: '', run: 'helper', kind: 'helper', start: Date.now(), spans: [], usage: emptyUsage(), ttft: [] }
  const engine = newEngineState()
  let child: ChildProcess | null = null
  let why: string | null = null
  let rejectStopped!: (error: Error) => void
  const stopped = new Promise<never>((_resolve, reject) => { rejectStopped = reject })
  const stopChild = () => {
    const target = child
    if (!target?.pid || target.exitCode !== null) return
    const fallback = () => { try { target.kill() } catch { /* already gone */ } }
    try {
      void Promise.resolve(d.killTree(target.pid)).then((ok) => { if (ok === false) fallback() }, fallback)
    } catch { fallback() }
  }
  const stop = (reason: string) => {
    if (why) return
    why = reason
    // Stopping a process and receiving its close event are separate operations.
    // Neither a failed tree stop nor inherited open pipes may hold the card busy.
    rejectStopped(new Error(reason))
    stopChild()
  }
  const timer = setTimeout(() => stop(`${d.label ?? 'Codex'} didn’t finish within ${Math.round(d.timeoutMs / 1000)} seconds, so it was stopped.`), d.timeoutMs)
  timer.unref?.()
  const onAbort = () => stop(d.signal ? helperStopped(d.signal).message : 'It was stopped.')
  if (d.signal?.aborted) {
    clearTimeout(timer)
    throw new Error('It was stopped.')
  }
  d.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const r = await Promise.race([stopped, runCodexExec({
      stopOversized: stopChild,
      start: d.start,
      input: d.input,
      onStarted: (c) => {
        child = c
        if (why) stopChild()
      },
      onEvent: (ev) => {
        for (const e of codexExecEvents(ev)) applyEngineEvent(timed, engine, e, Date.now())
        const breach = d.watch?.(ev)
        if (breach) stop(breach)
        if (ev?.type === 'turn.failed') stop(String(ev.error?.message || 'Codex stopped with an error. Try again, or send your original wording.'))
      }
    })])
    if (why) throw new Error(why)
    // Codex also reports warnings as errors ("Model metadata for … not found"): a turn that completed
    // with an answer and a clean exit stands.
    const answered = r.exitCode === 0 && r.turns > 0 && !!r.lastMessage.trim()
    if (r.failed && !answered) throw new Error(r.failed)
    if (!r.lastMessage.trim()) throw new Error('Codex gave no answer.')
    const end = Date.now()
    return { ...r, text: r.lastMessage, modelMs: splitJob({ ...timed, end }, end).model }
  } finally {
    clearTimeout(timer)
    d.signal?.removeEventListener('abort', onAbort)
  }
}

// Preparation (usage, version and guard setup) is part of the helper's existing
// time budget too. A late preparation result must never start a cancelled call.
function helperStopped(signal: AbortSignal): Error {
  return signal.reason instanceof Error && signal.reason.name !== 'AbortError' ? signal.reason : new Error('It was stopped.')
}

function waitForHelper<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(helperStopped(signal))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

// ---- The runner (runModel.ts gives it the app's pieces; tests give it stand-ins) ----

export interface ModelRequest {
  route?: EngineerRoute // internal resolved prompt-engineer intent; never accepted from tool arguments
  validate?: () => void // reviewer route/quota/policy, checked again immediately before its child starts
  userModel?: string // trusted UI choice for this specific helper, never a tool argument
  kind: string // what it is, in a few plain words ("Next steps review"): logs and the processes list
  cwd: string // where it runs (its project's folder, or one of Evani.App's own)
  timeoutMs: number
  // The helper's Claude call as it always ran (`claude -p …` and its stdin): Claude and a model of
  // the user's own run it as it is; Codex reads it (helperPlan).
  args: string[]
  input?: string
  projectId?: string | null // else the project `cwd` is in
  account?: string // the Claude account (else the project's)
  images?: boolean // the input carries a picture (a model without pictures refuses)
  duringPause?: boolean // part of Restart & update itself (its summary): not held by its pause
  // Codex only: how the call reads there, where it isn't what its Claude call says.
  plan?: Partial<HelperPlan>
  // Codex only, a helper that reads the project where Codex's sandbox can't be used here (Windows
  // without MXC): 'text' runs it with no tools (it works from its request), 'refuse' says so.
  readFallback?: 'text' | 'refuse'
  investigation?: boolean // restrict read helpers further to local inspection only
  signal?: AbortSignal
  // The owner or a brief chose this call's model: never swapped for another (REPO-30, modelLadder.ts).
  keepModel?: boolean
  // Codex only: 'owner' for a QQloop review, which the owner allowed to run on the account's credits once its plan is
  // used up (TOOL-24, under Evani.App's own guard, codexCreditGuard.ts). Unset: as every helper always ran.
  credits?: 'owner'
  // Said when a Claude call ran on another model than the one it named (it was off, or couldn't be reached).
  onModelChoice?: (c: LadderChoice) => void
  // Only in the owner's Claude bundle (SAFE-14): never a ChatGPT sign-in, a model of his own or a paid key; when Claude
  // can't take it, a plain refusal (Evani.Map's "What is this?").
  claudeOnly?: boolean
}

// A decided engine (Claude's sign-in already read when it mattered).
export type HelperEngine = Exclude<EngineChoice, { check: true }>

export interface HelperGuard {
  args: string[]
  env: Record<string, string>
  sandbox: string[] | null
  mode: string
  watch: (ev: any) => string | null
  end: () => Promise<void>
}

export type HelperCredential = { method: 'subscription'; codexPath: string; codexHome: string } | { method: 'api-key' }

export interface HelperWorld {
  ownModel: (projectId: string) => boolean
  projectForFolder: (cwd: string) => string | null
  project: (projectId: string) => { name: string; path: string } | undefined
  claudeInstalled: () => boolean // Claude Code on PATH (or the Claude command set in Settings)
  claudeAccounts: () => { id: string; status: string }[]
  refreshClaude: () => Promise<unknown> // claude auth status, every account
  openai: () => OpenAiHelperAccount[]
  // Claude, or a model of the user's own: the call exactly as it always ran (claude.ts runClaude).
  runClaude: (req: ModelRequest) => Promise<string>
  // Automatic accounts: the Claude account a helper with no account of its own runs on
  // (accountPolicy.ts helperAccount): the project's, or another of the bundle when that one is
  // out; { error } when every account of the bundle is out. Unset: the project's, as before.
  claudeAccountFor?: (projectId: string | null, model?: string) => { id: string; from?: string; reason?: string } | { error: string }
  // Restart & update's pause gate for one Codex helper: go (and say when it ends), or why not.
  gate: (projectId: string | null, label: string) => { go: true; end: () => void } | { go: false; why: string }
  credential: (account: string) => HelperCredential // throws with a plain reason
  prepareHome: (home: string) => string | null
  codexVersion: (exe: string) => Promise<number[] | null>
  minCodexVersion: string
  versionAtLeast: (v: number[] | null, min: string) => boolean
  models: (account: string) => CodexModel[]
  readUsage: (account: string) => Promise<void> // the plan's usage and models, read again (no quota)
  capacityFailed?: (account: string) => void
  // A review starting on credits (the card's "On credits"; the returned function ends it), and OpenAI refusing one for
  // a limit while credits remain (Evani.App then holds credits there for a while: no retry loop). main/codexCreditGuard.ts.
  creditWork?: (account: string) => () => void
  creditsRefused?: (account: string) => void
  modelGroups?: () => ProviderModelGroup[]
  toggles: () => ModelToggles
  catalog?: () => CatalogList | null // the Claude models Settings lists (else modelToggles' installed list)
  setUpGuard: (
    p: { id: string; name: string; path: string },
    runId: string,
    add: Record<string, string>,
    codex: { exe: string; version: number[] | null },
    mode: 'text' | 'read',
    investigation?: boolean
  ) => Promise<{ guard: HelperGuard } | { error: string }>
  spawn: (exe: string, args: string[], o: { env: Record<string, string>; cwd: string }, meta: { name: string; account: string; project: string; projectId: string }) => ChildProcess
  killTree: (pid: number) => unknown
  tmpdir: () => string
  log: (line: string) => void
  now?: () => number
}

const CLAUDE_CHECK_MS = 5 * 60_000

export function createHelperRunner(w: HelperWorld) {
  const now = () => (w.now ? w.now() : Date.now())
  let checkedAt = -Infinity
  // What the chats' own Claude engine found about each Claude account: signed in (it started) or out.
  const chatSignIn = new Map<string, boolean>()

  // `cli`: the helper runs Claude Code from PATH (`claude -p`), so without it Claude can't run it;
  // else (the QQloop reviewer) it runs on the engine bundled with Evani.App.
  function facts(projectId: string | null, checked: boolean, cli = true): EngineFacts {
    const claudeInstalled = w.claudeInstalled()
    let claude: EngineFacts['claude'] = 'maybe'
    if (cli && !claudeInstalled) claude = 'no'
    else {
      try {
        const list = w.claudeAccounts()
        const seen = (id: string) => chatSignIn.get(id)
        if (list.some((a) => a.status === 'signed-in' || seen(a.id) === true)) claude = 'yes'
        else if (list.length && list.every((a) => a.status === 'signed-out' || seen(a.id) === false)) claude = 'no'
      } catch {
        // Not known: 'maybe'.
      }
    }
    let openai: OpenAiHelperAccount[] = []
    try {
      openai = w.openai()
    } catch {
      // None known.
    }
    return { ownModel: !!projectId && w.ownModel(projectId), claude, claudeInstalled, claudeChecked: checked || now() - checkedAt < CLAUDE_CHECK_MS, openai }
  }

  // The engine for a helper of this project, reading Claude's sign-in first when that decides it.
  async function engineFor(projectId: string | null): Promise<HelperEngine> {
    const before = facts(projectId, false)
    if (!before.ownModel && before.claude !== 'yes') {
      for (const a of before.openai.filter((a) => a.status === 'signed-in' && a.codex && codexUsageNeedsRefresh(a.codex.usage, now())).slice(0, 4)) await w.readUsage(a.id)
    }
    let choice = chooseHelperEngine(facts(projectId, false))
    if ('check' in choice) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([w.refreshClaude(), new Promise((resolve) => (timer = setTimeout(resolve, 20_000)))])
      } catch {
        // Unread: what's known stands.
      } finally {
        if (timer) clearTimeout(timer)
      }
      checkedAt = now()
      choice = chooseHelperEngine(facts(projectId, true))
    }
    return 'check' in choice ? { engine: 'claude' } : choice
  }

  // The QQloop reviewer's engine, chosen now without reading anything (its session opens at once).
  // It runs on the engine bundled with Evani.App, so Claude Code on PATH doesn't matter; a sign-in
  // not known either way stays on Claude, as before.
  function reviewerEngine(projectId: string | null): HelperEngine {
    const choice = chooseHelperEngine(facts(projectId, true, false))
    return 'check' in choice ? { engine: 'claude' } : choice
  }

  // A Claude call that names a fixed model (`--model haiku`) runs on the shared ladder, see REPO-30
  // (modelLadder.ts); any other call runs exactly as asked.
  function runClaudeOnLadder(req: ModelRequest, account?: string): Promise<string> {
    const send = (r: ModelRequest) => w.runClaude(account ? { ...r, account } : r)
    const at = req.args.indexOf('--model')
    const plan = !req.keepModel && !req.userModel && !req.route && at >= 0 ? modelLadder((w.catalog ?? currentList)(), w.toggles(), req.args[at + 1] ?? '') : null
    if (!plan) return send(req)
    return runOnLadder<string>({
      plan,
      run: (model) => {
        if (model === req.args[at + 1]) return send(req) // the call as it was asked
        const args = [...req.args]
        args[at + 1] = model
        return send({ ...req, args })
      },
      failed: unreachableReply,
      onChoice: (c) => {
        w.log(`${req.kind}: ran on ${c.used} because ${c.because}`)
        req.onModelChoice?.(c)
      }
    })
  }

  async function run(req: ModelRequest): Promise<string> {
    const projectId = req.projectId ?? w.projectForFolder(req.cwd)
    if (req.route) {
      const route = req.route
      const validate = () => {
        req.validate?.()
        const group = w.modelGroups?.().find(g => g.engine === (route.engine === 'own' ? 'custom' : route.engine === 'codex' ? 'openai' : 'claude') && (g.id === route.account || g.aliases?.includes(route.account)))
        const policy = accountModelToggles(w.toggles(), group?.modelModes, group?.disabledModelEfforts)
        if (route.engine === 'own' && w.modelGroups && (!group || group.eligible === false || !group.models.some(m => m.id === route.model))) throw new Error('This helper’s selected provider model is unavailable.')
        if (route.effort && (!modelEffortOn(policy, route.model, route.effort) || group?.models.find(m => m.id === route.model)?.efforts && !group.models.find(m => m.id === route.model)!.efforts.includes(route.effort))) throw new Error('This helper’s selected effort is unavailable for its account.')
        if (!modelAllowed(route.model, req.userModel === route.model, policy)) throw new Error(`${route.model} is unavailable for this helper in Settings > Chat & agents > Models.`)
      }
      validate()
      if (route.engine === 'codex') {
        const a = w.openai().find((a) => a.id === route.account)
        if (!a || a.method !== 'subscription') throw new Error('The selected prompt-engineer ChatGPT connection is unavailable.')
        const plan = { ...helperPlan(req.args, req.input ?? ''), ...req.plan, model: route.model }
        return claudeShapedReply(plan, await askCodex({ ...req, projectId, validate }, plan, { account: a.id, label: labelOf(a) }))
      }
      if (route.engine === 'claude' && (!w.claudeInstalled() || !w.claudeAccounts().some((a) => a.id === route.account && a.status !== 'signed-out' && a.status !== 'signing-in'))) throw new Error('The selected prompt-engineer Claude connection is unavailable.')
      return w.runClaude({ ...req, account: route.account, validate })
    }
    const choice = await engineFor(projectId)
    if (req.claudeOnly && ('refuse' in choice || choice.engine !== 'claude')) throw new Error(CLAUDE_ONLY_REFUSAL)
    if ('refuse' in choice) throw new Error(choice.refuse)
    // Claude with no account named, in Automatic: another account of the bundle when the project's is out.
    if (choice.engine === 'claude' && !req.account && w.claudeAccountFor) {
      const at = req.args.indexOf('--model')
      const on = w.claudeAccountFor(projectId, at >= 0 ? req.args[at + 1] : undefined)
      if ('error' in on) throw new Error(on.error)
      if (on.from) {
        w.log(`${req.kind}: ran on ${on.id} because ${on.reason ?? `${on.from} can't take it`}`)
        return runClaudeOnLadder(req, on.id)
      }
    }
    // Its own model, or Claude: exactly as before (a fixed cheap Claude model: the ladder, REPO-30).
    if (choice.engine === 'claude') return runClaudeOnLadder(req)
    if (choice.engine !== 'codex') return w.runClaude(req)
    const plan: HelperPlan = { ...helperPlan(req.args, req.input ?? ''), ...(req.plan ?? {}) }
    return claudeShapedReply(plan, await askCodex({ ...req, projectId }, plan, choice))
  }

  // One helper on Codex, on the sign-in `on` names; its answer in words.
  async function askCodex(req: Omit<ModelRequest, 'args'> & { projectId: string | null }, plan: HelperPlan, on: { account: string; label: string }): Promise<CodexHelperAnswer> {
    const controller = new AbortController()
    const abort = () => controller.abort(new Error('It was stopped.'))
    if (req.signal?.aborted) abort()
    else req.signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => controller.abort(new Error(`Codex didn’t finish within ${Math.round(req.timeoutMs / 1000)} seconds, so it was stopped. Try again, or send your original wording.`)), req.timeoutMs)
    timer.unref?.()
    try {
      return await askCodexNow({ ...req, signal: controller.signal }, plan, on)
    } finally {
      clearTimeout(timer)
      req.signal?.removeEventListener('abort', abort)
    }
  }

  async function askCodexNow(req: Omit<ModelRequest, 'args'> & { projectId: string | null; signal: AbortSignal }, plan: HelperPlan, on: { account: string; label: string }): Promise<CodexHelperAnswer> {
    if (req.signal.aborted) throw helperStopped(req.signal)
    req.validate?.()
    const started = now()
    if (plan.tools === 'work') throw new Error(`${req.kind} changes files, which needs a Claude account: helpers on ChatGPT only answer or read. Connect Claude in Settings › Accounts to use it.`)
    // Restart & update: none starts while it pauses (the update's own summary goes).
    const gate = req.duringPause ? null : w.gate(req.projectId, `${req.kind} (Codex)`)
    if (gate && !gate.go) throw new Error(`${gate.why} Try again once Evani.App is back.`)
    let scratch = ''
    try {
      scratch = fs.mkdtempSync(path.join(w.tmpdir(), 'evani-helper-'))
      let cred: HelperCredential
      try {
        cred = w.credential(on.account)
      } catch (e) {
        throw new Error(`${on.label} can’t be used for this: ${(e as Error).message}`)
      }
      if (cred.method !== 'subscription') throw new Error(`${on.label} uses an API key, and helpers on OpenAI run only on a ChatGPT sign-in for now.`)
      const exe = cred.codexPath
      const homeProblem = w.prepareHome(cred.codexHome)
      if (homeProblem) throw new Error(`${on.label}’s Codex folder couldn’t be made (${homeProblem}).`)
      const version = await waitForHelper(w.codexVersion(exe), req.signal)
      if (!w.versionAtLeast(version, w.minCodexVersion))
        throw new Error(`Evani.App’s safety checks need Codex ${w.minCodexVersion} or newer, and ${version ? `this PC has ${version.join('.')}` : 'the Codex version on this PC couldn’t be read'}. Update Codex, then try again.`)
      // A launch/round rechecks capacity even when the catalog is already known.
      await waitForHelper(w.readUsage(on.account), req.signal)
      const credits = req.credits ?? true
      const validateCapacity = () => {
        const a = w.openai().find((a) => a.id === on.account)
        if (!a || a.method !== 'subscription' || !usable(a, undefined, credits)) throw new Error(a ? whyNotUsable(a, undefined, credits) : 'The selected ChatGPT account is no longer available.')
        return !!a.codex && credits === 'owner' && codexOwnerOnCredits(a.codex.usage, now())
      }
      validateCapacity()
      const toggles = w.toggles()
      const model = plan.model
        ? w.models(on.account).find((m) => m.id === plan.model && modelAllowed(m.id, req.userModel === m.id, toggles))
        : codexModelForTier(w.models(on.account), plan.tier, toggles.offModels)
      if (!model) throw new Error(plan.model ? `${on.label} does not offer the selected model ${plan.model}, or it is unavailable in Settings > Chat & agents > Models.` : `${on.label}’s Codex models couldn’t be read, so this didn’t run. Press Check again on it in Settings › Accounts.`)
      const effort = plan.model ? allowedModelEffort(model, plan.effort ?? undefined, toggles) : codexEffortForTier(plan.tier, model, plan.effort, toggles.offEfforts)

      const live = req.projectId ? w.project(req.projectId) : undefined
      // A text-only helper runs in an empty folder of its own: no project rules or files to load.
      let mode: 'text' | 'read' = plan.tools === 'read' ? 'read' : 'text'
      const where = (m: 'text' | 'read') => (m === 'read' ? req.cwd : scratch)
      const runId = `helper-${randomBytes(6).toString('hex')}`
      const guardFor = (m: 'text' | 'read') => {
        const pending = w.setUpGuard({ id: req.projectId ?? 'evani-helper', name: live?.name ?? 'Evani.App', path: where(m) }, runId, { CODEX_HOME: cred.codexHome }, { exe, version }, m, req.investigation)
        // A guard created after cancellation still owns resources to release.
        void pending.then((set) => { if (req.signal.aborted && 'guard' in set) void set.guard.end().catch(() => {}) }, () => {})
        return waitForHelper(pending, req.signal)
      }
      let set = await guardFor(mode)
      let note: string | undefined
      if ('error' in set && mode === 'read' && req.readFallback === 'text') {
        mode = 'text'
        note = 'Files can’t be read on this PC this time: work from what the request gives you, and say so where it matters.'
        set = await guardFor(mode)
      }
      if ('error' in set) throw new Error(`${req.kind} didn’t run on ${on.label}: ${set.error}`)
      const guard = set.guard
      let onCredits = false
      let endCredits: (() => void) | undefined
      try {
        const images = plan.images.map((img, i) => {
          const file = path.join(scratch, imageFileName(img, i))
          fs.writeFileSync(file, Buffer.from(img.data, 'base64'))
          return file
        })
        const cwd = where(mode)
        const args = codexExecArgs({ cwd, model: model.id, ...(effort ? { effort } : {}), guard: guard.args, sandbox: guard.sandbox, readOnly: true, ephemeral: true, images })
        w.log(`${req.kind} runs on ${on.label} (Codex ${model.id}${effort ? `, effort ${effort}` : ''}; ${guard.mode}) (${runId})`)
        if (req.signal.aborted) throw helperStopped(req.signal)
        req.validate?.()
        onCredits = validateCapacity()
        if (!modelAllowed(model.id, req.userModel === model.id, w.toggles())) throw new Error(`${model.id} is unavailable for this helper in Settings > Chat & agents > Models.`)
        if (onCredits) {
          endCredits = w.creditWork?.(on.account)
          w.log(`${req.kind} (${runId}) runs on ${on.label}'s OpenAI credits: its plan's allowance is used up`)
        }
        const r = await runCodexHelperExec({
          start: () =>
            w.spawn(exe, args, { env: guard.env, cwd }, { name: `${live?.name ?? 'Evani.App'} · ${req.kind} (Codex)`, account: on.label, project: live?.path ?? req.cwd, projectId: req.projectId ?? '' }),
          input: codexHelperPrompt(plan, mode, note),
          timeoutMs: req.timeoutMs,
          killTree: w.killTree,
          // The workers' watch, in a helper's words.
          watch: (ev) => guard.watch(ev)?.replace(/^the worker was stopped/, 'It was stopped') ?? null,
          ...(req.signal ? { signal: req.signal } : {})
        })
        w.log(`${req.kind} (${runId}) answered on Codex ${model.id}${r.usage ? `: tokens in ${r.usage.input} (cached ${r.usage.cached}) out ${r.usage.output}` : ''}`)
        return { text: r.text, model: model.id, account: on.label, ...(r.usage ? { usage: r.usage } : {}), ms: now() - started, ...(r.modelMs ? { apiMs: r.modelMs } : {}), ...(onCredits ? { credits: true as const } : {}) }
      } catch (e) {
        if (codexCapacityFailure((e as Error).message)) {
          w.capacityFailed?.(on.account)
          if (onCredits) w.creditsRefused?.(on.account)
        }
        throw e
      } finally {
        endCredits?.()
        await waitForHelper(guard.end(), req.signal)
        // Its plan's usage moved: read it again (no quota used), so the meter and Automatic mode see it.
        void w.readUsage(on.account).catch(() => {})
      }
    } finally {
      if (gate?.go) gate.end()
      try {
        if (scratch) fs.rmSync(scratch, { recursive: true, force: true })
      } catch {
        // A temp folder; cleared with the rest.
      }
    }
  }

  return {
    run,
    engineFor,
    reviewerEngine,
    askCodex,
    // A chat's own Claude engine started (true) or found the account signed out (false).
    noteChatSignIn: (account: string, signedIn: boolean): void => {
      chatSignIn.set(account, signedIn)
    }
  }
}
