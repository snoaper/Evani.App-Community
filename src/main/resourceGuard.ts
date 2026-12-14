// The computer-use guard, wired up (decisions: resourceGuardCore.ts). Started from
// setupAttention (attention.ts), so nothing runs at import time.
//
//   - Every 12 seconds: the PC's RAM and CPU from Node's own os module (free). The graphics
//     card is looked at (at most every 45 seconds) only while the process manager lists something.
//   - Only when something is over the owner's budget (default 80%, src/shared/resourceBudget.ts): one look at the whole process
//     list (one PowerShell or ps call, at most every 25 seconds) to add up what is really Evani.App's
//     (resourceCensusCore.ts), plus the process manager's rows (emulators, VMs, servers).
//   - A sustained, significant overload raises ONE needs-you card, at most once every 12 hours and never while
//     Settings has it off (busyCard.ts, SAFE-43); the watching goes on either way. Only after the owner clicks
//     "Yes please, pause to reduce load and restart later" does each project causing the load get
//     its census, and its orchestrator decides what to pause and for how long (jobFreeze.ts).
//   - resource_check (resourceTool.ts) answers from the same readings, kept for 5 seconds.
//
// Tests (headless copy only): globalThis.__vibedeckResourceTest feeds made-up readings.

import path from 'node:path'
import { budgetPercentOf } from '../shared/resourceBudget'
import { busyCardOn, busyCardShownAtOf } from '../shared/busyCard'
import { onAttentionAnswer, raiseAttention, settleAttention } from './askUserControl'
import { pickedIndex } from './attentionCore'
import { headless } from './health'
import { procView } from './procManager'
import { getState, updateState } from './store'
import { computerQueueRecent, computerQueueView } from './computerQueue'
import { createChecker, gpuShareOf, queueSectionLines, standing, usedPercents, type EvaniUse, type MachineSample } from './resourceCheckCore'
import { NO_LOAD, attribute, type EvaniLoad, type Job } from './resourceCensusCore'
import { projectInText } from './procOutsideCore'
import { GUARD_AGENT, GUARD_THREAD, createGuard, handOffFailedText, keyPrefix, withTracked, type TrackedJob } from './resourceGuardCore'
import { createSampler } from './resourceSample'
import { gpuPickNow } from './gpuPickNow'
import { setResourceDesk } from './resourceTool'
import { readRows } from './resourceRows'
import { handOffLoad, setupJobFreeze } from './jobFreeze'
import { appExe } from './appExe'
import { liveHostRecords } from './helperHostRoots'
import { liveProtection, protectCheckLines } from './liveProtectCore'
import { setCoreInfo, setCpuReading } from './cpuReading'
import { parseCoreInfo } from './cpuLoadCore'
import { nextRequest, onWorkJobLine, ownerOn, sendWorkJob } from './processJob'
import { setGpuReading } from './gpuReading'
import { carefulWhy, memoryNow } from './systemMemory'
import { memoryCardText, tightWhy } from './systemMemoryCore'
import { freshFootprint } from './procRegistry'
import { footprintLines, withGpu } from './footprintCore'
import { gpuProcUseNow } from './gpuProcUse'
import { namedUseLines } from '../shared/namedUse'
import { createMemoryWarn, WARN_KEY } from './memoryWarnCore'
import { appMemoryUsers, setAppMemoryUser, type AppMemoryUser } from './appMemoryUsers'
import os from 'node:os'

const TICK_MS = 12_000
const CENSUS_GAP_MS = 25_000 // the whole process list is read at most this often
const CENSUS_USABLE_MS = 120_000 // resource_check may use a list this old
const GPU_EVERY_MS = 45_000
const FOOTPRINT_FRESH_MS = 60_000 // resource_check's footprint is at most this old (else one look at the process list)

// The PC's card list (gpuGuard.ts keeps it in gpuPickNow): the card's name and memory when nvidia-smi is slow.
const sampler = createSampler({ cards: () => gpuPickNow().cards })
let census: { at: number; load: EvaniLoad } | null = null
let censusRunning: Promise<void> | null = null

const budget = (): number => budgetPercentOf(getState().settings)

// ---- The process list ----

const projectPaths = (): string[] => getState().projects.map((p) => p.path)
const censusContext = () => ({ appPid: process.pid, appName: path.basename(appExe()), projectPaths: projectPaths(), hosts: liveHostRecords() })

// One look at the whole list now (shared by whoever asks at the same time), unless a recent one is good enough.
async function ensureCensus(maxAgeMs: number): Promise<void> {
  if (census && Date.now() - census.at < maxAgeMs) return
  censusRunning ??= readRows()
    .then((rows) => {
      if (rows) census = { at: Date.now(), load: attribute(rows, censusContext()) }
    })
    .catch(() => {})
    .finally(() => {
      censusRunning = null
    })
  await censusRunning
}

// ---- What the process manager tracks ----

function trackedJobs(): TrackedJob[] {
  const out: TrackedJob[] = []
  try {
    for (const p of procView().projects) {
      for (const it of p.items) {
        out.push({ pid: it.pid, itemId: it.id, projectId: p.projectId, label: it.label, memBytes: it.memory ?? 0, cpuPercent: it.cpu ?? 0, processes: 1 + (it.helpers ?? 0) })
      }
    }
  } catch {
    // The list isn't ready: only the whole-PC look is used.
  }
  return out
}

function loadNow(machine: MachineSample): EvaniLoad {
  return withTracked(census ? census.load : NO_LOAD, trackedJobs(), machine.cpu.cores)
}

// For resource_check's "Evani.App's own jobs" line.
function evaniUse(machine: MachineSample): EvaniUse {
  const fresh = census && Date.now() - census.at < CENSUS_USABLE_MS
  const load = withTracked(fresh ? census!.load : NO_LOAD, trackedJobs(), machine.cpu.cores)
  const projects = new Set(load.jobs.map((j) => j.projectId ?? '?'))
  return {
    processes: load.processes,
    projects: load.processes ? projects.size : 0,
    memoryBytes: load.memBytes,
    cpuPercent: Math.round((100 * load.cpuCores) / Math.max(1, machine.cpu.cores)),
    gpuPercent: gpuShareOf(machine.gpu, new Set(load.pids))
  }
}

const isHot = (m: MachineSample): boolean => {
  const b = budget()
  return (['RAM', 'CPU', 'GPU'] as const).some((r) => standing(usedPercents(m)[r], b) === 'over')
}

// ---- The guard ----

// Whose a heavy job is: the processes panel's project for it, else the deepest project folder its command names. Never
// the project open on screen or the first one: a load nobody can be tied to is nobody's (2026-12-11, a Satoshi's Deep test
// was put down to another project).
const projectFor = (job: Job): string | null => {
  const s = getState()
  if (job.projectId && s.projects.some((p) => p.id === job.projectId)) return job.projectId
  return projectInText(job.rootCmd, s.projects.map((p) => ({ id: p.id, path: p.path })))
}

let shownFallback = 0 // when the card was shown, if saving it failed (this run only)
let skew = 0 // the headless check moves the guard's clock on instead of waiting (test handle only)
const guard = createGuard({
  budget,
  now: () => Date.now() + skew,
  raise: (item) => !!raiseAttention(item),
  settle: (key, why) => void settleAttention((r) => r.key === key, why),
  // "Yes please, pause to reduce load": each project causing the load gets its census (jobFreeze.ts).
  handOff: async (over, job) => {
    const machine = await sampler.sample({ waitForCpu: true, gpuMaxAgeMs: GPU_EVERY_MS }).catch(() => null)
    const result = machine
      ? await handOffLoad({ machine, budget: budget(), over }).catch((e) => ({ ok: false, projects: 0, error: (e as Error).message }))
      : { ok: false, projects: 0, error: "Evani.App couldn’t measure the computer just now." }
    if (!result.ok) {
      const projectId = projectFor(job)
      if (projectId)
        raiseAttention({
          source: 'resource',
          key: `${keyPrefix}failed:${Date.now()}`,
          projectId,
          agentId: GUARD_AGENT,
          thread: GUARD_THREAD,
          fyi: true,
          original: handOffFailedText(result.error)
        })
    }
    return result
  },
  projectFor,
  projectName: (id) => getState().projects.find((p) => p.id === id)?.name,
  // The owner's limits on the card (busyCard.ts, SAFE-43): the switch in Settings, and the time it was last shown,
  // saved in the settings file at once so a restart or an update never brings it back inside the 12 hours.
  enabled: () => busyCardOn(getState().settings),
  shownAt: () => Math.max(busyCardShownAtOf(getState().settings), shownFallback),
  markShown: (at) => {
    try {
      updateState((s) => {
        s.settings.busyCardShownAt = at
      })
    } catch {
      // The save failed: the guard keeps the time for this run (it never stops for it).
      shownFallback = at
    }
  }
})

// ---- Short of memory: one plain heads-up ----
//
// 2026-11-06 (@jdholst's 8 GB Mac, three unexpected closes): nothing told him the computer was short
// of memory. When memory stays tight for MEMORY_TIGHT_TICKS looks in a row, or Evani.App started
// carefully after closing unexpectedly twice, one information card says so (at most every
// MEMORY_CARD_GAP_MS); the computer queue meanwhile runs one heavy job at a time (systemMemory.ts).
const MEMORY_TIGHT_TICKS = 5 // about a minute
const MEMORY_CARD_GAP_MS = 2 * 60 * 60_000
const MEMORY_KEY = 'resource-memory:' // its own keys: never the overload card's (keyPrefix)
let tightTicks = 0
let memoryCardAt = 0
let carefulTold = false

function memoryNotice(): void {
  const why = tightWhy(memoryNow())
  tightTicks = why ? tightTicks + 1 : 0
  const careful = carefulWhy()
  const now = Date.now() + skew
  const due = (careful && !carefulTold) || tightTicks >= MEMORY_TIGHT_TICKS
  if (!due || (memoryCardAt && now - memoryCardAt < MEMORY_CARD_GAP_MS)) return
  const s = getState()
  const projectId = s.projects.find((p) => p.id === s.selectedProjectId)?.id ?? s.projects[0]?.id
  if (!projectId) return
  memoryCardAt = now
  if (careful) carefulTold = true
  raiseAttention({
    source: 'resource',
    key: `${MEMORY_KEY}${now}`,
    projectId,
    agentId: GUARD_AGENT,
    thread: GUARD_THREAD,
    fyi: true,
    original: memoryCardText(careful ? 'careful' : 'tight')
  })
}

// ---- The memory warning (memoryWarnCore.ts): what Evani.App itself runs that holds the memory, with Stop ----
// Never held back by the busy card's 12 hours; never stops anything by itself.
const memoryWarn = createMemoryWarn({
  now: () => Date.now() + skew,
  budget,
  raise: (item) => !!raiseAttention(item),
  settle: (key, why) => void settleAttention((r) => r.key === key, why),
  projectFor: (u: AppMemoryUser) => {
    const s = getState()
    if (u.projectId && s.projects.some((p) => p.id === u.projectId)) return u.projectId
    return s.projects.find((p) => p.id === s.selectedProjectId)?.id ?? s.projects[0]?.id ?? null
  }
})

function warnLook(): void {
  const m = memoryNow()
  memoryWarn.feed({ totalBytes: m.totalBytes, availBytes: m.availBytes, users: appMemoryUsers(Date.now()) })
}

async function tick(): Promise<void> {
  try {
    memoryNotice()
  } catch {
    // the heads-up must never stop the guard
  }
  try {
    warnLook()
  } catch {
    // nor must the memory warning
  }
  const tracked = trackedJobs()
  let machine = await sampler.sample({ waitForCpu: false, gpuMaxAgeMs: tracked.length ? GPU_EVERY_MS : null })
  // The computer queue admits heavy jobs by this reading (computerQueueCore.ts), and keeps its graphics-card bound by the
  // card's (gpuReading.ts). Each core's load, and the process owner's word on the small cores and the processor queue
  // (its answer comes back by itself: setupResourceGuard), make it count what the average hides (cpuLoadCore.ts).
  setCpuReading(machine.cpu.percent, Date.now(), machine.cpu.perCore ?? null)
  askCores()
  if (machine.gpu.source !== 'none') setGpuReading(machine.gpu.percent)
  if (!isHot(machine)) {
    // A card that is open still needs to see calm readings, to go away by itself.
    guard.feed({ machine, load: null })
    if (!tracked.length) guard.idle()
    return
  }
  // Something is over: the graphics card too (it was skipped when nothing was listed), and who is using it.
  if (machine.gpu.source === 'none' && !machine.gpu.percent) machine = { ...machine, gpu: await sampler.gpu(GPU_EVERY_MS) }
  await ensureCensus(CENSUS_GAP_MS)
  guard.feed({ machine, load: loadNow(machine) })
}

// The process owner's `cores` answer (procown/src/bin/owner/qos.rs): asked each look, read when it comes. An older owner
// doesn't answer; the queue then reads the average as before.
function askCores(): void {
  try {
    if (process.platform === 'win32' && ownerOn()) sendWorkJob(`cores ${nextRequest()}`)
  } catch {
    // no owner: the plain average
  }
}

let timer: NodeJS.Timeout | null = null
function schedule(): void {
  timer = setTimeout(() => {
    void tick()
      .catch(() => {})
      .finally(schedule)
  }, TICK_MS)
  timer.unref?.()
}

let started = false

export function setupResourceGuard(): void {
  if (started) return
  started = true
  setupJobFreeze()
  onWorkJobLine((line) => {
    if (line.kind === 'cores') setCoreInfo(parseCoreInfo(line.info, Date.now()))
  })

  // resource_check: the same readings, kept for 5 seconds.
  const checker = createChecker({
    sample: async () => {
      const m = await sampler.sample({ waitForCpu: true, gpuMaxAgeMs: 5000 })
      setCpuReading(m.cpu.percent, Date.now(), m.cpu.perCore ?? null)
      if (isHot(m)) await ensureCensus(CENSUS_GAP_MS) // over the budget already: say whose it is
      return m
    },
    evani: evaniUse,
    budget,
    protect: () => protectCheckLines(liveProtection()),
    queue: () => queueSectionLines(computerQueueView(), computerQueueRecent()),
    // Evani.App's whole footprint (procRegistry.ts): the census at most a minute old, else one look now.
    footprint: async () => {
      if (headless) return null
      const [f, gpu] = await Promise.all([freshFootprint(FOOTPRINT_FRESH_MS), gpuProcUseNow().catch(() => null)])
      if (!f) return null
      // Who uses the whole PC, by plain name (SAFE-32), from the same look: no second listing.
      // Loaded later, so this file never waits on the activity log at start-up.
      const named = await import('./namedUse').then((m) => m.namedUseNow(FOOTPRINT_FRESH_MS)).catch(() => null)
      return [...footprintLines(withGpu(f, gpu), os.totalmem() / 1048576, Date.now() - f.at), ...(named ? namedUseLines(named) : [])]
    },
    now: () => Date.now()
  })
  setResourceDesk({ check: () => checker.check(), machine: () => checker.machine(), budget })

  // The card: "Yes please, pause to reduce load" hands it to the orchestrators (the card then says so),
  // "No, leave them running" waits 30 minutes, closing the card waits 10.
  onAttentionAnswer('resource', (r) => {
    // The memory warning: Stop (its first button) stops only the job it names; nothing else is touched.
    if (r.key?.startsWith(WARN_KEY)) {
      if (r.state === 'resolved') memoryWarn.forget(r.key)
      else memoryWarn.answered(r.key, r.state === 'answered' ? (pickedIndex(r) === 0 ? 'stop' : 'leave') : 'dismiss')
      return 'app'
    }
    if (!r.key || r.key.startsWith(`${keyPrefix}failed:`) || r.key.startsWith(MEMORY_KEY)) return 'app'
    if (r.state === 'resolved') guard.forget(r.key)
    else {
      const how = r.state === 'answered' ? (pickedIndex(r) === 0 ? 'pause' : 'carry') : 'dismiss'
      void guard.answered(r.key, how)
      if (how === 'pause') return 'orchestrator'
    }
    return 'app'
  })

  if (headless && process.env.VIBEDECK_RESOURCE_TEST === '1') {
    // A handle for the headless check (scripts/resource-guard-check.mjs): made-up readings, and the real prompts.
    const g = globalThis as Record<string, unknown>
    const testStopped: string[] = []
    g.__vibedeckResourceTest = {
      advance: (ms: number) => void (skew += ms),
      feed: (machine: MachineSample, load: EvaniLoad) => guard.feed({ machine, load: withTracked(load, [], machine.cpu.cores) }),
      // The memory warning with a made-up job (scripts/resource-guard-check.mjs --memory-warn): Stop only records it.
      memoryWarn: (reading: { totalBytes: number; availBytes: number }, user: { id: string; label: string; detail?: string; bytes: number }) => {
        setAppMemoryUser({ ...user, kind: 'motion-export', at: Date.now(), stopLabel: 'Stop the export', stop: () => void testStopped.push(user.id) })
        return memoryWarn.feed({ ...reading, users: appMemoryUsers(Date.now()) })
      },
      memoryStopped: () => [...testStopped],
      prompts: async () => {
        const { orchestratorOptions } = await import('./orchestrator') // later, so this file never waits on it at start-up
        const project = getState().projects[0]
        const o = orchestratorOptions(project, (async () => ({ behavior: 'deny', message: '' })) as never)
        const append = (o.systemPrompt as { append?: string }).append ?? ''
        return { orchestrator: append, workers: Object.fromEntries(Object.entries(o.agents ?? {}).map(([k, v]) => [k, v.prompt])), allowed: o.allowedTools }
      }
    }
    return
  }
  schedule()
}
