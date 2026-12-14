// Wires the file register (WORK-23; the rules src/shared/fileRegister.ts, the store fileRegisterCore.ts, its life
// fileRegisterLifeCore.ts) to Evani.App: the step hooks, the jobs' ends, the timers, the weekly card and the tools.
//
//   - A Write, Edit, MultiEdit or NotebookEdit step that made a file puts it on the register (PreToolUse looks whether
//     it was there; PostToolUse, on addinHooks.ts's line, notes it). Every step is its job's heartbeat.
//   - A job's start (SubagentStart) lists what git does not track; its end, however it came (finished, failed, stopped,
//     handed over: activity.ts runs, onRunEnded, onRunRelinked, and a check every ten minutes), lists it again and runs
//     the one end step. A job Evani.App lost, or one silent past the heartbeat timeout, is closed by the daily sweep.
//   - At start-up each project is backfilled once (what is there goes on the register as "not reviewed"), the daily
//     sweep runs at most once a day, and the weekly card is looked for (the first open on a Monday).
// Nothing here deletes: the sweep's "past its 7 days" list goes to Disk clean-up's delete path only where that is wired
// (setRegisterDeleter, which the reviewed deletion work sets; unset, nothing is ever deleted).

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { getActivity, onHookEvent, onRunEnded, onRunRelinked } from './activity'
import { onToolResult } from './addinHooks'
import { getState, findProject } from './store'
import { onAttentionAnswer, raiseAttention } from './askUserControl'
import { pickedIndex } from './attentionCore'
import { runBounded } from './boundedRunCore'
import { headless } from './health'
import { userProjects } from '../shared/assistant'
import { registerSettingsOf, type RegisterEntry } from '../shared/fileRegister'
import { rosterFor, workerPolicyOf } from '../shared/workers'
import { devWorkRoot } from '../../scripts/devWork.mjs'
import * as core from './fileRegisterCore'
import { listUntracked } from './fileRegisterScanCore'
import { createRegisterLife, orchestratorJob, REVIEWER_TITLE, type LifeCard, type LifeProject, type LifeRun, type RegisterLife } from './fileRegisterLifeCore'
import { setRegisterToolDesk } from './fileRegisterTool'
import { noteCompletedJob } from './jobCleanupCore'
import type { AgentRun } from '../shared/types'

const WRITING_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const TICK_MS = 10 * 60_000
const AGENT = 'file-register'
const THREAD = 'Weekly clean-up'

let life: RegisterLife | null = null
let deleter: ((project: LifeProject, due: readonly RegisterEntry[]) => Promise<void>) | null = null

// The reviewed deletion work sets Disk clean-up's delete path here; until then nothing the register lists is deleted.
export function setRegisterDeleter(fn: typeof deleter): void {
  deleter = fn
}
export const registerLife = (): RegisterLife | null => life

function logLine(line: string): void {
  try {
    const dir = path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'file-register.log')
    if (fs.existsSync(file) && fs.statSync(file).size > 512 * 1024) fs.renameSync(file, `${file}.old`)
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // Logging must never be the thing that fails.
  }
}

const projectsNow = (): LifeProject[] => userProjects(getState().projects).filter((p) => !!p.path).map((p) => ({ id: p.id, name: p.name, path: p.path }))

function lifeRun(r: AgentRun): LifeRun {
  const startedAt = typeof r.startedAt === 'number' ? r.startedAt : Date.parse(String(r.startedAt)) || 0
  return {
    id: r.id,
    ...(r.task ? { task: r.task } : {}),
    ...(r.worker ? { worker: r.worker } : {}),
    startedAt,
    ...(r.lastAt ? { lastAt: r.lastAt } : {}),
    ...(r.endedAt ? { endedAt: r.endedAt } : {}),
    ...(r.paused ? { paused: true } : {}),
    ...(r.handedOver ? { handedOver: true } : {}),
    ...(r.continues ? { continues: r.continues } : {}),
    ...(r.end?.kind ? { endKind: r.end.kind } : {})
  }
}

const git = async (args: readonly string[], cwd: string): Promise<string> => {
  const r = await runBounded('git', [...args], { cwd, timeoutMs: 10 * 60_000, maxBytes: 64 * 1024 * 1024 })
  if (r.code !== 0 || r.timedOut || r.tooLong || r.error) throw new Error(r.error || r.stderr.slice(0, 200) || `git exited ${r.code}`)
  return r.stdout
}

const workRootOf = (root: string): string | null => {
  try {
    return devWorkRoot(root)
  } catch {
    return null
  }
}

// A bounded size: files under a folder, links never followed, at most 20 000 entries looked at (a lower bound past it).
async function sizeOf(abs: string): Promise<number | null> {
  let left = 20_000
  let total = 0
  const stack = [abs]
  while (stack.length) {
    const p = stack.pop()!
    let st: fs.Stats
    try {
      st = await fs.promises.lstat(p)
    } catch {
      if (p === abs) return null
      continue
    }
    if (st.isSymbolicLink()) continue
    if (!st.isDirectory()) {
      total += st.size
      continue
    }
    let names: string[] = []
    try {
      names = await fs.promises.readdir(p)
    } catch {
      continue
    }
    for (const n of names) {
      if (--left < 0) return total
      stack.push(path.join(p, n))
    }
  }
  return total
}

function raise(card: LifeCard): void {
  raiseAttention({
    source: 'register',
    key: card.key,
    projectId: card.projectId,
    agentId: AGENT,
    thread: THREAD,
    ...(card.fyi ? { fyi: true } : {}),
    original: {
      question: card.question,
      reason: card.reason,
      impact: card.impact,
      ...(card.options ? { options: card.options } : {}),
      ...(card.optionDescriptions ? { optionDescriptions: card.optionDescriptions } : {}),
      ...(card.optionButtons ? { optionButtons: card.optionButtons } : {})
    }
  })
}

// The reviewer starts through the project's orchestrator, as a worker of the exact type named (the cheapest model on).
async function startReviewer(projectId: string, worker: string, brief: string): Promise<void> {
  const chat = await import('./chat')
  const p = findProject(projectId)
  if (!p) return
  const text =
    `[Evani.App] The owner pressed "Launch clean-up reviewer" on the weekly clean-up card. Start one worker now: worker type "${worker}" ` +
    `(the cheapest model switched on in Settings; no other type), titled "${REVIEWER_TITLE}" exactly, with this brief unchanged:\n\n${brief}`
  chat.sendMessage(p, text, [], { auto: true, shown: 'Weekly clean-up: start the clean-up reviewer' })
  logLine(`weekly: reviewer asked for (${worker}) in ${p.name}`)
}

const projectFor = (id: string): LifeProject | undefined => projectsNow().find((p) => p.id === id)

// Who a tool call is from, as the register sees it, and the project it may look at.
function whoFor(projectId: string, agentId: string, other?: string): { who: core.Who; root: string; name: string } | string {
  const here = projectFor(projectId)
  if (!here || !life) return 'The file register is not available for this project.'
  const now = Date.now()
  const orchestrator = !agentId || agentId === 'orchestrator'
  const reviewer = !orchestrator && life.isReviewer(projectId, agentId)
  const meta = orchestrator ? { by: 'Orchestrator' } : life.metaOf(projectId, agentId)
  const who: core.Who = { job: orchestrator ? orchestratorJob(now) : agentId, role: orchestrator ? 'orchestrator' : reviewer ? 'reviewer' : 'helper', ...meta }
  if (!other) return { who, root: here.path, name: here.name }
  const want = other.trim().toLowerCase()
  const there = projectsNow().find((p) => p.id === other || p.name.toLowerCase() === want)
  if (!there) return `No project called "${other}". Leave project out for this one.`
  if (there.id === here.id) return { who, root: here.path, name: here.name }
  if (!reviewer) return 'Only the weekly clean-up reviewer looks at other projects’ registers.'
  return { who, root: there.path, name: there.name }
}

let started = false

export function setupFileRegister(): void {
  if (started) return
  started = true
  core.setRegisterIndexFile(path.join(app.getPath('userData'), 'file-register-index.json'))
  const indexFile = core.registerIndexFile()!
  life = createRegisterLife({
    now: () => Date.now(),
    projects: projectsNow,
    runs: (projectId) => getActivity(projectId).runs.map(lifeRun),
    list: (root) => listUntracked(root, git, { workRoot: workRootOf(root) }),
    settings: () => registerSettingsOf(getState().settings),
    indexFile,
    raise,
    shownProject: () => getState().selectedProjectId ?? null,
    reviewerWorkers: () => {
      const s = getState()
      const p = s.projects.find((x) => x.id === s.selectedProjectId) ?? s.projects[0]
      return rosterFor(workerPolicyOf(p)).map((w) => w.name)
    },
    startReviewer: (projectId, worker, brief) => void startReviewer(projectId, worker, brief).catch((e) => logLine(`weekly: ${(e as Error).message}`)),
    deleteDue: async (project, due) => {
      if (deleter) await deleter(project, due)
    },
    sizeOf,
    log: logLine
  })
  const l = life

  setRegisterToolDesk({
    who: whoFor,
    list: (root, who, f) => core.listEntries(root, { ...(f.mine ? { job: who.job } : {}), ...(f.overdue ? { overdue: true } : {}), ...(f.status ? { status: f.status } : {}), limit: f.limit, offset: f.offset }),
    review: (root, who, items, done) => {
      const p = projectsNow().find((x) => path.resolve(x.path).toLowerCase() === path.resolve(root).toLowerCase())
      return core.reviewEntries(root, who, items, { jobOpen: p ? l.jobOpenIn(p.id) : () => false, done, waitDays: registerSettingsOf(getState().settings).waitDays }, { ...(p ? { name: p.name, projectId: p.id } : {}) })
    },
    add: (root, who, rel, purpose) => core.addEntry(root, who, { path: rel, ...(purpose ? { purpose } : {}) })
  })

  // Was the file there before the step? (PreToolUse; the note comes with the step's end, below.)
  const before = new Map<string, { abs: string; file: boolean; place: boolean }>()
  onHookEvent((project, event, _activity, input) => {
    try {
      if (event === 'SubagentStart' && input?.agent_id) void l.jobStarted(project.id, String(input.agent_id))
      // The Claude hook and native worker-end path can both report a
      // completion. Use the same coalesced, post-reconciliation check.
      if (event === 'SubagentStop') finishLater(project.id, String(input?.agent_id ?? ''), true)
      if (event !== 'PreToolUse' || !WRITING_TOOLS.has(String(input?.tool_name)) || !input?.tool_use_id || !project.path) return
      const t = input.tool_input ?? {}
      const raw = String(t.file_path ?? t.notebook_path ?? '')
      if (!raw) return
      const abs = path.resolve(String(input.cwd || project.path), raw)
      const place = core.placeOf(project.path, abs)
      if (!place) return
      if (before.size > 500) before.delete(before.keys().next().value as string)
      before.set(String(input.tool_use_id), { abs, file: fs.existsSync(abs), place: fs.existsSync(place.abs) })
    } catch {
      // A step is never held up by the register.
    }
  })
  onToolResult((project, input) => {
    try {
      const event = String(input?.hook_event_name ?? '')
      if (event !== 'PostToolUse' && event !== 'PostToolUseFailure') return
      const job = input?.agent_id ? String(input.agent_id) : orchestratorJob(Date.now())
      const call = String(input?.tool_use_id ?? '')
      const was = before.get(call)
      before.delete(call)
      if (WRITING_TOOLS.has(String(input?.tool_name)) && project.path && was !== undefined) {
        const t = input.tool_input ?? {}
        const raw = String(t.file_path ?? t.notebook_path ?? '')
        if (raw) {
          const abs = path.resolve(String(input.cwd || project.path), raw)
          if (abs === was.abs) setImmediate(() => l.stepWrote(project.id, job, abs, !was.file, !was.place))
        }
      } else l.stepRan(project.id, job)
    } catch {
      // Never in a step's way.
    }
  })
  // Give the final file events and handover a chance to arrive first. Only
  // a successful terminal run can ask for its own scratch to be considered.
  const ending = new Map<string, Set<string>>()
  function finishLater(projectId: string, job: string, successful: boolean): void {
    const jobs = ending.get(projectId)
    if (jobs) {
      if (successful && job) jobs.add(job)
      else jobs.delete(job)
      return
    }
    ending.set(projectId, new Set(successful && job ? [job] : []))
    setTimeout(() => {
      const finished = ending.get(projectId)
      ending.delete(projectId)
      void l.reconcile(projectId).then(() => {
        if (headless || !finished?.size) return
        const runs = getActivity(projectId).runs
        for (const id of finished) {
          const r = runs.find(x => x.id === id)
          if (!r?.endedAt || r.endedHow || r.paused || r.handedOver || r.end?.kind === 'failed' || r.end?.kind === 'stopped' ||
              runs.some(x => x.continues === id)) continue
          noteCompletedJob(projectId, id)
        }
      }).catch(e => logLine(`deferred job cleanup: ${(e as Error).message}`))
    }, 30_000).unref?.()
  }
  onRunEnded((projectId, job, how) => finishLater(projectId, job, !how))
  onRunRelinked((projectId) => void l.reconcile(projectId).catch(() => {}))

  onAttentionAnswer('register', (r) => {
    const key = r.key ?? ''
    if (key.startsWith('register-week:')) {
      const picked = r.state === 'answered' ? pickedIndex(r) : null
      const out = l.weeklyAnswer(key, picked === -1 ? null : picked)
      if (out.why && picked === 0) logLine(`weekly: not started: ${out.why}`)
    }
    return 'app'
  })
  if (headless) return // test instances: the hooks only; no backfill, sweep or weekly card

  const tick = async (): Promise<void> => {
    for (const p of projectsNow()) await l.reconcile(p.id).catch((e) => logLine(`${p.name}: reconcile: ${(e as Error).message}`))
    await l.dailySweep().catch((e) => logLine(`sweep: ${(e as Error).message}`))
    try {
      l.weeklyCheck()
    } catch (e) {
      logLine(`weekly: ${(e as Error).message}`)
    }
  }
  // The backfill, one project at a time, then the first tick (which raises the week's card if it is due).
  setTimeout(() => {
    void (async () => {
      for (const p of projectsNow()) {
        try {
          if (await l.backfill(p.id)) logLine(`${p.name}: backfilled`)
        } catch (e) {
          logLine(`${p.name}: backfill: ${(e as Error).message}`)
        }
      }
      await tick()
    })()
  }, 3 * 60_000).unref?.()
  setInterval(() => void tick(), TICK_MS).unref?.()

}
