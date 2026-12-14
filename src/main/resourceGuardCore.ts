// The computer-use guard's decisions (resourceGuard.ts wires it to the PC and the cards).
// Electron-free: tests feed made-up readings (tests/resource-guard.test.mjs).
//
// What it does. Every 10-15 seconds the PC's RAM, CPU and GPU are looked at (a free check).
// When one is over the owner's budget (default 80%) for about 30 seconds AND what Evani.App's
// own work uses is a significant part of it, it raises ONE needs-you card:
//   "Evani's jobs are using a lot of your computer (memory 86%). Would you like to pause any of them?"
// with "Yes please, pause to reduce load and restart later" (recommended) and "No, leave them
// running for 30 minutes".
//
// The card shows at most once every 12 hours, counted from when it was shown, and Settings can turn it off
// (src/shared/busyCard.ts, SAFE-43); the watching goes on either way, but nothing is asked or paused.
//
// Never anything paused without the owner's click: the card's first button hands the choice to the
// orchestrator of each project causing the load (resourceGuard.ts sends it the load census; it picks
// which jobs to pause and for how long with pause_jobs: jobFreezeCore.ts); "carry on" is respected
// for 30 minutes; at most one card is open; and over budget because of other programs (not
// Evani.App's) gives no card.

import { memoryWords } from '../shared/procs'
import { isVisibleText } from '../shared/cardContract'
import { normalizeBudgetPercent } from '../shared/resourceBudget'
import { busyCardHeld } from '../shared/busyCard'
import { gpuShareOf, usedPercents, type MachineSample, type Resource } from './resourceCheckCore'
import type { EvaniLoad, Job } from './resourceCensusCore'
import type { RaiseInput } from './askUserCore'
import { RESOURCE_PAUSE_OPTION } from '../shared/jobFreeze'

export const SUSTAIN_MS = 30_000 // over the budget this long before anything is asked
export const SNOOZE_MS = 30 * 60_000 // "let it carry on"
export const DISMISS_SNOOZE_MS = 10 * 60_000 // the card closed without an answer
export const PAUSE_SNOOZE_MS = 10 * 60_000 // "pause to reduce load": the orchestrators' time to pause jobs before it may ask again
export const QUIET_SETTLE_MS = 30_000 // an open card goes away when the load has been fine this long
export const SIGNIFICANT_POINTS = 10 // Evani.App's own work is at least this many points of the PC...
export const SIGNIFICANT_SHARE = 0.4 // ...and at least this share of what is used

export const GUARD_AGENT = 'resource-guard'
export const GUARD_THREAD = 'Computer use'
export const keyPrefix = 'resource:'

// Programs known to lean on the graphics card, for when the card can't say whose load it is.
const GPU_USERS = /qemu|emulator|ffmpeg|ollama|llama|blender|unity|unreal|python|torch|onnx|whisper|comfy|stable|vlc|obs/i

export interface Shares {
  used: Record<Resource, number | null>
  // Evani.App's own work, in points of the whole PC (GPU: of the card; null: not told apart).
  evani: Record<Resource, number | null>
}

export function sharesOf(machine: MachineSample, load: EvaniLoad): Shares {
  const used = usedPercents(machine)
  const gpu = gpuShareOf(machine.gpu, new Set(load.pids))
  return {
    used,
    evani: {
      RAM: machine.ram.totalBytes > 0 ? Math.round((100 * load.memBytes) / machine.ram.totalBytes) : null,
      CPU: Math.round((100 * load.cpuCores) / Math.max(1, machine.cpu.cores)),
      GPU: gpu
    }
  }
}

// Is Evani.App's work a significant part of what this resource shows used?
export function significant(resource: Resource, s: Shares, load: EvaniLoad): boolean {
  const used = s.used[resource]
  const mine = s.evani[resource]
  if (used === null) return false
  if (mine === null) return resource === 'GPU' && load.jobs.some((j) => GPU_USERS.test(j.label))
  return mine >= SIGNIFICANT_POINTS && mine >= SIGNIFICANT_SHARE * used
}

// The heaviest job for a resource that is too full, named on the card (null: none of it is a job).
export function heaviestFor(resource: Resource, jobs: readonly Job[]): Job | null {
  if (!jobs.length) return null
  const by = resource === 'RAM' ? (j: Job) => j.memBytes : (j: Job) => j.cpuCores * 1e12 + j.memBytes / 1e6
  return [...jobs].sort((a, b) => by(b) - by(a))[0]
}

// ---- Merging what the process manager tracks (emulators, VMs, servers) ----

export interface TrackedJob {
  pid: number
  itemId: string
  projectId: string
  label: string
  memBytes: number
  cpuPercent: number // % of the whole PC (as the process list shows it)
  processes: number
}

// The census's jobs plus the process manager's rows: the same program once (it learns its project
// and row), programs the census could not tie to Evani.App (a detached emulator) added.
export function withTracked(load: EvaniLoad, tracked: readonly TrackedJob[], cores: number): EvaniLoad {
  const jobs = load.jobs.map((j) => ({ ...j }))
  const pids = new Set(load.pids)
  let processes = load.processes
  let memBytes = load.memBytes
  let cpuCores = load.cpuCores
  for (const t of tracked) {
    const known = jobs.find((j) => j.pids.includes(t.pid))
    if (known) {
      known.projectId ??= t.projectId
      known.itemId ??= t.itemId
      continue
    }
    const cpu = (t.cpuPercent / 100) * Math.max(1, cores)
    jobs.push({ rootPid: t.pid, rootName: '', rootCmd: '', label: t.label, processes: t.processes, memBytes: t.memBytes, cpuCores: cpu, why: 'app', pids: [t.pid], projectId: t.projectId, itemId: t.itemId })
    if (!pids.has(t.pid)) {
      pids.add(t.pid)
      processes += t.processes
      memBytes += t.memBytes
      cpuCores += cpu
    }
  }
  jobs.sort((a, b) => b.cpuCores - a.cpuCores || b.memBytes - a.memBytes)
  return { processes, memBytes, cpuCores, jobs, pids: [...pids] }
}

// ---- The card, in plain words ----

export interface CardFacts {
  budget: number
  over: { resource: Resource; percent: number }[]
  job: Job
  projectName?: string
  cores: number
}

// The parts of the computer in everyday words (the face never says RAM, CPU or GPU).
const PLAIN_RESOURCE: Record<Resource, string> = { RAM: 'memory', CPU: 'processor', GPU: 'graphics card' }

export function cardText(f: CardFacts): { question: string; reason: string; impact: string; options: string[]; recommendedWhy: string; context: string } {
  const what = f.over.map((o) => `${PLAIN_RESOURCE[o.resource] ?? 'load'} ${o.percent}%`).join(', ')
  const names = f.over.map((o) => PLAIN_RESOURCE[o.resource] ?? 'load').join(' and ')
  const cpu = Math.round((100 * f.job.cpuCores) / Math.max(1, f.cores))
  const mem = memoryWords(f.job.memBytes)
  const size = [mem ? `${mem} of memory` : '', f.job.cpuCores >= 0.1 ? `${cpu}% of the processor` : ''].filter(Boolean).join(' and ')
  const where = f.projectName && isVisibleText(f.projectName) ? ` in ${f.projectName}` : ''
  // A job's label is often a command ("node run-shard.mjs"): plain words on the face, the label under Details.
  const job = isVisibleText(f.job.label) ? f.job.label : `a program ${where ? 'started' : 'one of your projects started'}`
  return {
    question: `Evani's jobs are using a lot of your computer (${what}). Would you like to pause any of them?`,
    reason: `Your computer has been above ${f.budget}% of its ${names} for more than half a minute, and the jobs your projects started are a big part of it. The heaviest is ${job}${where}: ${size}${f.job.processes > 1 ? `, with ${f.job.processes} programs running together` : ''}.`,
    impact: 'If it keeps going, your computer can slow down or crash. Nothing is paused unless you choose to.',
    options: [RESOURCE_PAUSE_OPTION, 'No, leave them running for 30 minutes'],
    recommendedWhy: 'Your orchestrator pauses only what it must, for as short a time as it can, and the jobs carry on by themselves afterwards.',
    context: [
      `Over budget: ${f.over.map((o) => `${o.resource} ${o.percent}%`).join(', ')} (budget ${f.budget}%).`,
      `Heaviest job: ${f.job.label}${f.projectName ? ` (project ${f.projectName})` : ''}, ${mem || '0 MB'} memory, ${cpu}% CPU, ${f.job.processes} process${f.job.processes === 1 ? '' : 'es'}, root process ${f.job.rootPid}.`
    ].join('\n')
  }
}

// The heads-up when the pausing could not be handed on: a plain face; the error itself under Details
// (it can be a raw message from deep inside), unless it is already plain words.
export function handOffFailedText(error: string | undefined): { question: string; reason: string; impact: string; context?: string } {
  const why = (error ?? '').trim()
  return {
    question: 'Couldn’t hand the pausing to an orchestrator.',
    reason: why && isVisibleText(why) ? why : 'Something went wrong on Evani.App’s side; the exact error is under Details.',
    impact: 'Nothing was paused. You can close a heavy program from the PC button in the top bar.',
    ...(why ? { context: `Error: ${why.slice(0, 600)}` } : {})
  }
}

export const RESOURCE_SITUATION =
  'Evani.App watches how hard your computer is working, so your projects’ jobs never slow it down or crash it. They had kept it very busy for over half a minute.'
export const RESOURCE_OPTION_EFFECTS = [
  'Your orchestrator pauses only the heaviest jobs, for as short a time as it can; they carry on by themselves afterwards.',
  'Everything keeps running as it is, and Evani.App doesn’t ask again for 30 minutes, even if your computer stays busy.'
]

// The needs-you card for these facts.
export function cardItem(key: string, projectId: string, f: CardFacts): RaiseInput {
  const text = cardText(f)
  return {
    source: 'resource',
    key,
    projectId,
    agentId: GUARD_AGENT,
    thread: GUARD_THREAD,
    // ASK-20: the situation and what each answer does, so the card (and "While you were away") explains itself.
    original: { question: text.question, reason: text.reason, impact: text.impact, options: text.options, optionDescriptions: RESOURCE_OPTION_EFFECTS, situation: RESOURCE_SITUATION, context: text.context },
    recommended: 0,
    recommendedWhy: text.recommendedWhy
  }
}

// ---- The guard ----

export interface GuardDeps {
  budget(): number
  now(): number
  // Put the card up; false when it was not shown (already known, or no chat to show it in).
  raise(item: RaiseInput): boolean
  settle(key: string, why: string): void
  // Hand the choice to the orchestrators of the projects causing the load (they get the census
  // and pause what they choose); only ever called after the owner's click.
  handOff(over: { resource: Resource; percent: number }[], job: Job): Promise<{ ok: boolean; error?: string }>
  // Which project's chat shows the card for this job.
  projectFor(job: Job): string | null
  projectName(id: string): string | undefined
  // The owner's limits on the card (busyCard.ts, SAFE-43). Missing: the card is on and was never shown.
  // Is the card switched on (Settings)? Off: it never shows, and an open one goes away.
  enabled?(): boolean
  // When the card was last shown (ms since 1970, 0: never), kept across restarts; markShown saves a new time.
  shownAt?(): number
  markShown?(at: number): void
}

export type Outcome = 'quiet' | 'watching' | 'snoozed' | 'open' | 'card' | 'no-job' | 'off' | 'held'

export interface GuardTick {
  machine: MachineSample
  // What Evani.App's own work uses; null when it was not measured (nothing was over the budget).
  load: EvaniLoad | null
}

interface OpenCard {
  key: string
  job: Job
  over: { resource: Resource; percent: number }[]
  quietSince: number | null
}

export function createGuard(d: GuardDeps) {
  const overSince = new Map<Resource, number>()
  let snoozedUntil = 0
  let open: OpenCard | null = null
  let seq = 0

  function quiet(): void {
    overSince.clear()
  }

  function feed(tick: GuardTick): Outcome {
    const now = d.now()
    const budget = normalizeBudgetPercent(d.budget())
    const load = tick.load
    const used = usedPercents(tick.machine)
    const shares = load ? sharesOf(tick.machine, load) : null

    // Which resources are over the budget now, with Evani.App's own work a significant part of it.
    const over: { resource: Resource; percent: number }[] = []
    for (const r of ['RAM', 'CPU', 'GPU'] as const) {
      const u = used[r]
      if (u !== null && u >= budget && load && shares && significant(r, shares, load)) over.push({ resource: r, percent: u })
    }
    for (const r of ['RAM', 'CPU', 'GPU'] as const) {
      if (over.some((o) => o.resource === r)) overSince.set(r, overSince.get(r) ?? now)
      else overSince.delete(r)
    }

    const on = d.enabled ? d.enabled() : true
    if (open) {
      // The card waits for the owner. It goes by itself when the load has been fine for a while,
      // or when the owner turned the card off in Settings.
      if (!on) {
        const key = open.key
        open = null
        d.settle(key, 'You turned this card off in Settings.')
        return 'off'
      }
      if (over.length) open.quietSince = null
      else {
        open.quietSince ??= now
        if (now - open.quietSince >= QUIET_SETTLE_MS) {
          const key = open.key
          open = null
          d.settle(key, 'The load went down by itself.')
        }
      }
      return 'open'
    }
    if (!over.length) return overSince.size ? 'watching' : 'quiet'

    const sustained = over.filter((o) => now - (overSince.get(o.resource) ?? now) >= SUSTAIN_MS)
    if (!sustained.length) return 'watching'
    // The owner's limits (busyCard.ts): off in Settings, or already shown in the last 12 hours: the guard keeps
    // watching, but nothing is asked, paused or auto-answered.
    if (!on) return 'off'
    if (busyCardHeld(d.shownAt ? d.shownAt() : 0, now)) return 'held'
    if (now < snoozedUntil) return 'snoozed'

    const job = heaviestFor(sustained[0].resource, load!.jobs)
    if (!job) return 'no-job' // sessions and shells only: nothing that could be paused
    const projectId = d.projectFor(job)
    if (!projectId) return 'no-job'
    const key = `${keyPrefix}${now}:${++seq}`
    const shown = d.raise(cardItem(key, projectId, { budget, over: sustained, job, projectName: d.projectName(projectId), cores: tick.machine.cpu.cores }))
    if (!shown) return 'no-job'
    d.markShown?.(now) // the 12 hours start now, whatever the owner answers
    open ={ key, job, over: sustained, quietSince: null }
    return 'card'
  }

  return {
    feed,
    // Nothing of Evani.App's is running: forget what was building up.
    idle: quiet,
    isOpen: () => open?.key ?? null,
    snoozedUntil: () => snoozedUntil,
    // The owner answered the card (or closed it): 'pause' (the first button), 'carry' or 'dismiss'.
    async answered(key: string, how: 'pause' | 'carry' | 'dismiss'): Promise<{ ok: boolean; error?: string } | null> {
      if (!open || open.key !== key) return null
      const card = open
      open = null
      quiet()
      if (how === 'carry') {
        snoozedUntil = d.now() + SNOOZE_MS
        return null
      }
      if (how === 'dismiss') {
        snoozedUntil = d.now() + DISMISS_SNOOZE_MS
        return null
      }
      snoozedUntil = d.now() + PAUSE_SNOOZE_MS
      return d.handOff(card.over, card.job)
    },
    // The card was settled from outside (the project was removed...): the guard is free to ask again.
    forget(key: string): void {
      if (open?.key === key) open = null
    }
  }
}
