// The usage forecast: what the sidebar's usage bars are expected to reach once
// the current work finishes (the faint blue part; see shared/usageForecast.ts
// for the sums). This file gathers the inputs from what Evani.App already
// tracks:
//   working agents      Threads (activity.ts), what each has used so far
//                       (agentUsage.ts), past-run medians (nextsteps.ts)
//   busy orchestrators  chat.ts; allowance = the median cost of one
//                       orchestrator turn, from each conversation's own cost
//                       divided by the prompts in it
//   queued messages     queueControl.ts; prompt engineer cards waiting for
//                       Confirm (promptEngineer.ts) with their estimates
//   schedules           scheduleControl.ts: next due time, average past run
// Recomputed at most every 10 seconds, and only pushed to the window when it
// changes ('usage:forecast').

import fs from 'node:fs'
import path from 'node:path'
import type { BrowserWindow, WebContents } from 'electron'
import type { Project } from '../shared/types'
import type { UsageCalibration } from '../shared/usageCost'
import { workerByName } from '../shared/workers'
import {
  forecastUsage,
  type AccountForecast,
  type ForecastAccount,
  type ForecastAgent,
  type ForecastInput,
  type ForecastPending,
  type ForecastSchedule
} from '../shared/usageForecast'
import { getActivity } from './activity'
import { getCalibration, getProjectUsage } from './agentUsage'
import { accountOf, knownAccounts, projectSlug, projectsDirFor } from './accountDirs'
import * as chat from './chat'
import { sizeOfRun, usageReference } from './nextsteps'
import { getCards } from './promptEngineer'
import { getQueues } from './queueControl'
import { updatePromptTally, type PromptTally } from './promptCountCore'
import { schedulesView } from './scheduleControl'
import { getState } from './store'
import { lastUsage } from './usage'
import { createVisibleTimer } from './visibleTimerCore'

const EVERY_MS = 10_000
const TURN_CACHE_MS = 10 * 60_000
const MAX_TRANSCRIPT = 64 * 1024 * 1024 // bigger conversations aren't read just to count prompts
const FALLBACK_TURN = 0.3 // % of the session limit, until an orchestrator turn has been measured

let ui: WebContents | null = null
let timer: ReturnType<typeof createVisibleTimer> | null = null
let last: AccountForecast[] = []
let lastJson = ''
let running: Promise<AccountForecast[]> | null = null
let computedAt = 0

// The forecast is only worked out while the window can be seen: hidden or
// minimised it pauses, and showing the window refreshes it at once.
export function setUsageForecastUi(webContents: WebContents, win: BrowserWindow): void {
  ui = webContents
  if (timer) return
  const visible = createVisibleTimer(EVERY_MS, () => void refreshForecast().catch(() => {}))
  timer = visible
  const sync = () => visible.setVisible(!win.isDestroyed() && win.isVisible() && !win.isMinimized())
  win.on('show', sync)
  win.on('hide', sync)
  win.on('minimize', sync)
  win.on('restore', sync)
  win.on('closed', () => visible.stop())
  sync()
}

// The latest forecast (recomputed if it's older than 10 seconds).
export async function getUsageForecast(): Promise<AccountForecast[]> {
  if (Date.now() - computedAt < EVERY_MS) return last
  return refreshForecast()
}

function refreshForecast(): Promise<AccountForecast[]> {
  running ??= compute()
    .then((value) => {
      last = value
      computedAt = Date.now()
      const json = JSON.stringify(value)
      if (json !== lastJson) {
        lastJson = json
        if (ui && !ui.isDestroyed()) ui.send('usage:forecast', value)
      }
      return value
    })
    .finally(() => (running = null))
  return running
}

const median = (list: number[]) => {
  const s = [...list].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

// ---- One orchestrator turn ----
// Each conversation's own cost (% of the session limit) divided by the
// prompts it has had; the median across projects.

const promptCounts = new Map<string, PromptTally>()
let turnCache: { at: number; value: number | undefined } | null = null

// Only the bytes added since the last count are read (promptCountCore.ts).
async function countPrompts(file: string): Promise<number> {
  let size: number
  try {
    size = (await fs.promises.stat(file)).size
  } catch {
    return 0
  }
  const known = promptCounts.get(file)
  if (known && known.size === size) return known.total
  if (size > MAX_TRANSCRIPT) return 0
  try {
    const tally = await updatePromptTally(file, size, known)
    promptCounts.set(file, tally)
    return tally.total
  } catch {
    return 0
  }
}

async function turnAllowance(projects: Project[]): Promise<number | undefined> {
  if (turnCache && Date.now() - turnCache.at < TURN_CACHE_MS) return turnCache.value
  const perTurn: number[] = []
  for (const project of projects) {
    if (!project.sessionId) continue
    try {
      const usage = await getProjectUsage(project)
      const session = usage.orchestrator?.session
      const prompts = await countPrompts(path.join(projectsDirFor(accountOf(project)), projectSlug(project.path), `${project.sessionId}.jsonl`))
      if (session !== undefined && session > 0 && prompts > 0) perTurn.push(session / prompts)
    } catch {
      // Skip that project.
    }
  }
  turnCache = { at: Date.now(), value: perTurn.length ? Math.round(median(perTurn) * 100) / 100 : undefined }
  return turnCache.value
}

// One orchestrator turn in % of the session limit, as measured above (undefined: not measured
// yet). Automatic accounts (accountAuto.ts) use it as the cost of the work at hand.
export function orchestratorTurnEstimate(): Promise<number | undefined> {
  return turnAllowance(getState().projects)
}

// Calibrations change slowly: asked for at most once a minute per account
// (asking brings the account's transcripts up to date).
const calibrations = new Map<string, { at: number; value: UsageCalibration | null }>()

async function calibrationOf(account: string): Promise<UsageCalibration | null> {
  const c = calibrations.get(account)
  if (c && Date.now() - c.at < 60_000) return c.value
  const value = await getCalibration(account).catch(() => null)
  calibrations.set(account, { at: Date.now(), value })
  return value
}

// ---- Everything together ----

export async function forecastInput(): Promise<ForecastInput> {
  const now = Date.now()
  const projects = getState().projects
  const accountFor = new Map(projects.map((p) => [p.id, accountOf(p)]))
  const reference = usageReference()

  const accounts: ForecastAccount[] = []
  for (const account of knownAccounts()) {
    const reading = lastUsage(account)
    const pick = (label: string) => {
      const l = reading?.limits.find((x) => x.label === label)
      const resetsAt = l && Date.parse(l.resetsAt)
      return l && resetsAt ? { percent: Number(l.percent) || 0, resetsAt } : undefined
    }
    const cal = await calibrationOf(account)
    accounts.push({ account, session: pick('Session'), week: pick('Week'), sessionPerDollar: cal?.session?.perDollar, weekPerDollar: cal?.week?.perDollar })
  }

  const agents: ForecastAgent[] = []
  const orchestrators: ForecastPending[] = []
  for (const project of projects) {
    const status = chat.chatStatus(project.id)
    if (status.busy) orchestrators.push({ account: accountFor.get(project.id)!, label: project.name })
    // Agents run inside their orchestrator: without it, a "working" thread is left over.
    const working = status.connected ? getActivity(project.id).runs.filter((r) => !r.endedAt) : []
    if (!working.length) continue
    const usage = await getProjectUsage(project).catch(() => null)
    for (const run of working) {
      agents.push({
        account: run.account ?? accountFor.get(project.id)!,
        label: run.task || run.worker,
        effort: workerByName(run.worker)?.effort,
        model: workerByName(run.worker)?.model,
        size: sizeOfRun(run),
        used: usage?.agents[run.id]?.session
      })
    }
  }

  const queued: ForecastPending[] = []
  for (const [projectId, q] of Object.entries(getQueues())) {
    const project = projects.find((p) => p.id === projectId)
    if (!project) continue
    for (const m of q.chat) queued.push({ account: accountFor.get(projectId)!, label: m.text.slice(0, 60) })
  }

  const cards: ForecastPending[] = []
  for (const project of projects) {
    for (const card of getCards(project.id)) {
      // An error card won't start anything until you act on it.
      if (card.state === 'error') continue
      cards.push({ account: accountFor.get(project.id)!, label: card.original.slice(0, 60), estimate: card.estimate })
    }
  }

  const schedules: ForecastSchedule[] = []
  const view = schedulesView()
  for (const s of view.schedules) {
    if (!s.enabled || !s.nextRunAt || !accountFor.has(s.projectId)) continue
    const past = (view.runs[s.id] ?? []).map((r) => r.usage?.session).filter((p): p is number => typeof p === 'number' && p >= 0)
    schedules.push({
      account: accountFor.get(s.projectId)!,
      label: s.name,
      dueAt: s.nextRunAt,
      average: past.length ? past.reduce((a, b) => a + b, 0) / past.length : undefined
    })
  }

  const busy = orchestrators.length || queued.length || cards.length || schedules.length
  const turn = busy ? await turnAllowance(projects) : undefined
  const low = reference.byEffort.low?.median
  return { now, reference, turnAllowance: turn ?? low ?? FALLBACK_TURN, accounts, agents, orchestrators, queued, cards, schedules }
}

async function compute(): Promise<AccountForecast[]> {
  return forecastUsage(await forecastInput())
}
