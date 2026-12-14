// Keep-warm pings for a project's orchestrator chat (off by default; the chat's
// "⋯" menu turns it on per project). The rules and the scheduler are in
// keepWarmCore.ts, the numbers and wording in shared/cacheWarmth.ts.
//
// A ping is a one-turn fork of the conversation (resume + forkSession, with
// persistSession: false, so nothing is written to the transcript and nothing
// shows in the chat), started with exactly the options the real chat uses
// (orchestratorOptions: model, system prompt, tools and MCP servers, effort,
// account), so its request starts with the same bytes and reads the same cache.
// It can't do anything: every tool call is refused (a PreToolUse hook that
// denies all, on top of maxTurns: 1), and Evani.App's process owner runs it like
// any other session. Its usage is checked afterwards (keepWarmCore.ts).
//
// Stops: the setting off, the chat closing, the computer going to sleep, and
// Evani.App quitting (stopKeepWarm in index.ts's before-quit).

import fs from 'node:fs'
import path from 'node:path'
import { app, powerMonitor } from 'electron'
import { query, type CanUseTool, type HookCallbackMatcher, type Options } from '@anthropic-ai/claude-agent-sdk'
import type { AppState } from '../shared/types'
import { addPing, keepWarmOffer, todayOf, KEEP_WARM_WINDOW_MS, PING_PROMPT, type KeepWarmStatus, type PingDay, type PingUsage } from '../shared/cacheWarmth'
import { createKeepWarm, STOP_WORDS, type WarmContext } from './keepWarmCore'
import { findProject, getState, updateState } from './store'
import { chatModel, chatStatus, onChatEnded, onMessageSent, onTurnEnd, postNotice } from './chat'
import { getContextInfo, setPingClock } from './contextInfo'
import { orchestratorOptions } from './orchestrator'
import { accountName, ownSession } from './procOwner'
import { accountOf } from './accountDirs'
import { claudeEnv } from './claude'
import { projectKeyEnv } from './keyVault'
import { sessionBilling } from './cacheTtl'
import { getCalibration } from './agentUsage'
import { FALLBACK_PER_DOLLAR } from '../shared/shrink'
import { queue } from './queueControl'
import { pauseState } from './pauseControl'
import { pauseGate } from './pauseGateCore'

const PING_TIMEOUT_MS = 3 * 60_000

// ---- Today's total (every chat), kept across restarts ----

const dayFile = () => path.join(app.getPath('userData'), 'keep-warm-today.json')
let day: PingDay | null = null
let dayLoaded = false

function loadDay(): PingDay | null {
  if (dayLoaded) return day
  dayLoaded = true
  try {
    const o = JSON.parse(fs.readFileSync(dayFile(), 'utf8'))
    if (o && typeof o.day === 'string' && Number.isFinite(o.pings) && Number.isFinite(o.usd)) day = { day: o.day, pings: o.pings, usd: o.usd }
  } catch {
    // None yet.
  }
  return day
}

function saveDay(): void {
  try {
    fs.writeFileSync(dayFile(), JSON.stringify(day))
  } catch {
    // Only the readout's total; nothing depends on it.
  }
}

// ---- One ping ----

const denyAll: HookCallbackMatcher = {
  hooks: [
    async () => ({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse' as const,
        permissionDecision: 'deny' as const,
        permissionDecisionReason: 'This is only a keep-warm check: no tools.'
      }
    })
  ]
}

async function runPing(projectId: string, ctx: WarmContext, signal: AbortSignal): Promise<{ model: string; usage: PingUsage }> {
  // Never while Restart & update is pausing (the scheduler holds off too: `held`).
  const gate = pauseGate.ask('keepWarm', { projectId })
  if (!gate.go) throw new Error(gate.why)
  const project = findProject(projectId)
  const deny: CanUseTool = async () => ({ behavior: 'deny', message: 'This is only a keep-warm check: no tools.' })
  // The real chat's options, so the request's prefix (tools, system prompt, model, effort) is the same.
  const { sessionId: _id, resumeSessionAt: _at, continue: _cont, ...base } = orchestratorOptions(project, deny)
  const abort = new AbortController()
  const stop = () => abort.abort()
  signal.addEventListener('abort', stop, { once: true })
  const timer = setTimeout(stop, PING_TIMEOUT_MS)
  const options: Options = {
    ...base,
    model: chatModel(projectId) || ctx.model || base.model,
    resume: ctx.sessionId,
    forkSession: true,
    persistSession: false,
    maxTurns: 1,
    canUseTool: deny,
    // Only the refusal: Evani.App's own hooks (Threads, the folder lock, ...) aren't for a ping.
    hooks: { PreToolUse: [denyAll] },
    includePartialMessages: false,
    abortController: abort
  }
  const owned = ownSession(
    options,
    { name: `${project.name} · keep warm`, account: accountName(accountOf(project)), project: project.path, projectId, kind: 'keepwarm' },
    { belowNormal: true }
  )
  owned.onStop(stop)
  let usage: any = null
  let model = String(options.model ?? '')
  // One short turn: the update pause waits for it rather than cut it off.
  const busy = pauseGate.track('keepWarm', `${project.name} · keep warm`, projectId)
  try {
    for await (const m of query({ prompt: PING_PROMPT, options })) {
      owned.output(m)
      if (m.type === 'system' && m.subtype === 'init' && m.model) model = m.model
      if (m.type === 'result') usage = m.usage
    }
  } finally {
    busy.end()
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    owned.end()
  }
  if (!usage) throw new Error(signal.aborted ? 'cancelled' : 'no answer')
  const n = (v: unknown) => (typeof v === 'number' && v > 0 ? v : 0)
  const write = n(usage.cache_creation_input_tokens)
  const write1h = Math.min(write, n(usage.cache_creation?.ephemeral_1h_input_tokens))
  return {
    model: model.replace(/\[1m\]$/i, ''),
    usage: { input: n(usage.input_tokens), output: n(usage.output_tokens), cacheRead: n(usage.cache_read_input_tokens), cacheWrite1h: write1h, cacheWrite5m: write - write1h }
  }
}

// ---- The scheduler, wired to the chat ----

const projectOf = (projectId: string) => getState().projects.find((p) => p.id === projectId)

const warm = createKeepWarm({
  now: () => Date.now(),
  setTimer: (fn, ms) => {
    const t = setTimeout(fn, ms)
    t.unref?.()
    return t
  },
  clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  // Not while the chat runs on a model provider of your own (src/shared/modelProviders.ts): no Anthropic cache to keep warm.
  enabled: (projectId) => !!projectOf(projectId)?.keepWarm && !projectOf(projectId)?.chatProvider && !projectOf(projectId)?.chatAccount,
  chat: (projectId) => {
    const s = chatStatus(projectId)
    return {
      open: !!projectOf(projectId) && s.connected && !s.starting,
      busy: s.busy || s.compacting,
      held: queue.isHeld(projectId) || pauseState().phase !== 'none'
    }
  },
  context: async (projectId) => {
    const project = projectOf(projectId)
    if (!project?.sessionId) return null
    const info = await getContextInfo(project, { pings: false }).catch(() => null)
    if (!info || !info.sessionRequests) return null
    return { sessionId: project.sessionId, model: info.model, lastAt: info.lastAt, ttl: info.ttl, compacted: !!info.compacted, used: info.used }
  },
  ping: runPing,
  record: (_projectId, ping) => {
    day = addPing(loadDay(), ping.at, ping.usd)
    saveDay()
  },
  say: (projectId, text) => postNotice(projectId, text)
})

setPingClock((projectId, sessionId) => warm.pingedAt(projectId, sessionId))

let started = false
export function startKeepWarm(): void {
  if (started) return
  started = true
  onTurnEnd((projectId) => void warm.turnEnded(projectId).catch(() => {}))
  onMessageSent((projectId) => warm.messageSent(projectId))
  onChatEnded((projectId) => warm.stop(projectId, STOP_WORDS.closed))
  // powerMonitor works only once the app is ready.
  void app.whenReady().then(() => powerMonitor.on('suspend', () => warm.stopAll(STOP_WORDS.sleep)))
}

export function stopKeepWarm(): void {
  warm.stopAll(STOP_WORDS.quit)
}

// The chat menu's switch.
export async function setProjectKeepWarm(projectId: string, on: boolean): Promise<AppState> {
  const state = updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (!p) return
    if (on) p.keepWarm = true
    else delete p.keepWarm
  })
  await warm.setEnabled(projectId, on).catch(() => {})
  return state
}

// A plan's "% of the 5-hour limit per $1" and "% of the week's limit per $1" (agentUsage.ts), asked at most every 5 minutes.
// The week's falls back to a typical rate until this account's own is measured (shrink.ts FALLBACK_PER_DOLLAR), marked rough.
interface PlanRates { session: number | null; week: number; weekRough: boolean }
const perDollarCache = new Map<string, { at: number; value: PlanRates }>()
async function planRatesOf(account: string): Promise<PlanRates> {
  const known = perDollarCache.get(account)
  if (known && Date.now() - known.at < 5 * 60_000) return known.value
  const cal = await getCalibration(account).catch(() => null)
  const measured = cal?.week?.perDollar
  const value: PlanRates = { session: cal?.session?.perDollar ?? null, week: measured && measured > 0 ? measured : FALLBACK_PER_DOLLAR.week, weekRough: !(measured && measured > 0) }
  perDollarCache.set(account, { at: Date.now(), value })
  return value
}

// For the readout: the setting, how it's paid for, and what the pings did.
export async function keepWarmStatus(projectId: string): Promise<KeepWarmStatus> {
  const project = findProject(projectId)
  const account = accountOf(project)
  const billing = sessionBilling({ ...claudeEnv(account), ...projectKeyEnv(project.id) }, account)
  const rates = billing === 'subscription' ? await planRatesOf(account) : null
  const info = await getContextInfo(project, { pings: false }).catch(() => null)
  const w = warm.window(projectId)
  const enabled = !!project.keepWarm
  return {
    enabled,
    billing,
    perDollar: rates?.session ?? null,
    perDollarWeek: rates?.week ?? null,
    weekRough: rates?.weekRough ?? false,
    offer: keepWarmOffer(info),
    state: enabled ? (w.state === 'off' ? 'waiting' : w.state) : 'off',
    ...(w.why && { why: w.why }),
    ...(w.nextAt && { nextPingAt: w.nextAt }),
    ...(w.lastRealAt && { until: w.lastRealAt + KEEP_WARM_WINDOW_MS }),
    pings: w.pings,
    ...(w.lastPing && { lastPing: { ...w.lastPing } }),
    today: todayOf(loadDay(), Date.now())
  }
}
