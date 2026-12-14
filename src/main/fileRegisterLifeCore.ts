// The file register's life (no Electron; the wiring is src/main/fileRegister.ts): when jobs start and end, the listing
// of shell-made files, the backfill, the daily sweep and the weekly card. Everything comes in through `deps` with an
// injected clock, so tests drive every ending a job can have.
//
// Why it is built this way (the 5 Whys of 16 Nov 2026, docs/artefact-lifecycle.md): files piled up because only some
// endings ran an end step (a stop, a failure or a tidy; never a normal finish, a crash or a hand-over), and no job was ever
// asked what its files were for. So the end step here does not wait to be told: `reconcile` compares the register's open
// jobs with Evani.App's own list of jobs, and a job that has ended in ANY way is closed through the one end step
// (fileRegisterCore.ts closeJob). A job Evani.App no longer knows, or one silent past the heartbeat timeout, is closed by
// the daily sweep. A hand-over passes its entries to the job that carries it on.

import path from 'node:path'
import {
  REGISTER_DEFAULTS,
  SWEEP_EVERY_MS,
  TTL_DAYS_DEFAULT,
  cheapestReviewer,
  countsOf,
  overSizeLimit,
  sizeWarningWords,
  weekKey,
  weeklyCardWords,
  weeklyDue,
  WEEKLY_LAUNCH,
  type JobEndHow,
  type RegisterEntry,
  type RegisterSettings
} from '../shared/fileRegister'
import * as core from './fileRegisterCore'
import type { ListedPath } from './fileRegisterCore'

export interface LifeRun {
  id: string
  task?: string
  worker?: string
  startedAt: number
  lastAt?: number
  endedAt?: number
  paused?: boolean
  handedOver?: boolean
  continues?: string
  endKind?: string // its recorded end: 'failed', 'stopped', ...
}
export interface LifeProject {
  id: string
  name: string
  path: string
}
export interface LifeCard {
  key: string
  projectId: string
  question: string
  reason: string
  impact: string
  options?: string[]
  optionDescriptions?: string[]
  optionButtons?: string[]
  fyi?: boolean
}

export interface LifeDeps {
  now(): number
  projects(): readonly LifeProject[]
  runs(projectId: string): readonly LifeRun[]
  list(root: string): Promise<ListedPath[] | null> // the git listing (fileRegisterScanCore.ts listUntracked)
  settings?(): RegisterSettings
  indexFile: string
  raise?(card: LifeCard): void
  shownProject?(): string | null // the project on screen
  reviewerWorkers?(): readonly string[] // the worker types switched on in Settings
  startReviewer?(projectId: string, worker: string, brief: string): void
  // Disk clean-up's one delete path, for what has waited its 7 days (wired only where deletion is reviewed and allowed;
  // unset: nothing is ever deleted, the entries stay on the waiting list and Disk clean-up shows them).
  deleteDue?(project: LifeProject, due: readonly RegisterEntry[]): Promise<void>
  sizeOf?(abs: string): Promise<number | null>
  log?(line: string): void
}

export const REVIEWER_TITLE = 'Weekly clean-up reviewer'
export const ORCHESTRATOR_JOB = 'orchestrator'

// The orchestrator's files are put down to one job per day ("orchestrator:2026-11-16"): it ends with the day, so what
// it left unsorted is flagged like any helper's.
export const orchestratorJob = (now: number): string => {
  const d = new Date(now)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${ORCHESTRATOR_JOB}:${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
export const isOrchestratorJob = (id: string): boolean => id === ORCHESTRATOR_JOB || id.startsWith(`${ORCHESTRATOR_JOB}:`)

const runOpen = (r: LifeRun): boolean => !r.endedAt || !!r.paused

export function endHowOf(r: LifeRun): JobEndHow {
  if (r.handedOver) return 'handed-over'
  if (r.endKind === 'failed') return 'failed'
  if (r.endKind === 'stopped') return 'stopped'
  return 'finished'
}

// The first job of a run's chain (its thread).
export function threadOf(runs: readonly LifeRun[], id: string): string {
  let cur = runs.find((r) => r.id === id)
  const seen = new Set<string>()
  while (cur?.continues && !seen.has(cur.id)) {
    seen.add(cur.id)
    const prev = runs.find((r) => r.id === cur!.continues)
    if (!prev) return cur.continues
    cur = prev
  }
  return cur?.id ?? id
}

export function reviewerBrief(projects: readonly { name: string; overdue: number }[], worker: string): string {
  const list = projects.map((p) => `- ${p.name}: ${p.overdue} entries`).join('\n')
  return [
    'Topic: Weekly clean-up of job files',
    '',
    `You are the weekly clean-up reviewer (${worker}). The owner pressed "${WEEKLY_LAUNCH}" on Evani.App's weekly card.`,
    'Sort every file on the file register that nobody has sorted yet (status missed-review or not-reviewed), in these projects:',
    list,
    '',
    'How:',
    '1. For each project, call file_register_list with overdue: true and project: <its name> (pages of 100).',
    '2. Look at each entry only as much as you need (its path, purpose, who made it, its size; open a file only when the name says nothing). Never change or delete a file yourself.',
    '3. Give each one a class with file_register_review (project: <its name>), in batches: delete-now for what can be made again or was only for a check; expires with a preset (7d, 30d, 90d) when a later job may still want it; keep-for-good when it is anything that is a result, a reference, the owner\'s, or that you are unsure about. When unsure, keep it: keeping is always the safe side.',
    '4. Never sort a file of a job that is still running (the tool refuses it), a file saved in git, or anything outside the project.',
    '5. What you mark delete-now waits 7 days on the waiting list before Evani.App deletes it, and the owner can keep or undo any of it in that time.',
    '6. Finish with a short report: how many you sorted into each class, and anything you kept because you were unsure.'
  ].join('\n')
}

export function createRegisterLife(d: LifeDeps) {
  const settings = (): RegisterSettings => d.settings?.() ?? REGISTER_DEFAULTS
  const log = (s: string): void => d.log?.(s)
  const projectOf = (id: string): LifeProject | undefined => d.projects().find((p) => p.id === id)
  const scanning = new Map<string, Promise<void>>() // one listing at a time per project
  const beats = new Map<string, number>() // job -> last beat written (throttled)
  const BEAT_EVERY_MS = 5 * 60_000

  // A running job with no sign of life (no step) for longer than the heartbeat timeout: it counts as ended (a crashed or
  // frozen session Evani.App has not noticed). A paused job is never silent: Evani.App itself holds it.
  const silent = (r: LifeRun, now: number): boolean => !r.endedAt && !r.paused && now - Math.max(r.lastAt ?? 0, r.startedAt) > settings().heartbeatHours * 3_600_000

  // Is a job still running, paused or held, as Evani.App's own list of jobs says (an unknown id, or a silent one: no)?
  function jobOpenIn(projectId: string): (job: string) => boolean {
    const runs = d.runs(projectId)
    const now = d.now()
    return (job: string) => {
      if (isOrchestratorJob(job)) return job === orchestratorJob(now) || job === ORCHESTRATOR_JOB
      const r = runs.find((x) => x.id === job)
      return !!r && runOpen(r) && !silent(r, now)
    }
  }

  function metaOf(projectId: string, job: string): { by?: string; worker?: string; thread?: string } {
    if (isOrchestratorJob(job)) return { by: 'Orchestrator' }
    const runs = d.runs(projectId)
    const r = runs.find((x) => x.id === job)
    return { ...(r?.task ? { by: r.task } : {}), ...(r?.worker ? { worker: r.worker } : {}), thread: threadOf(runs, job) }
  }

  function isReviewer(projectId: string, job: string): boolean {
    const r = d.runs(projectId).find((x) => x.id === job)
    if (!r || r.task !== REVIEWER_TITLE) return false
    const ix = core.readIndex(d.indexFile)
    const launched = ix.weekly.lastAnswer === 'launch' ? ix.weekly.lastAnswerAt ?? 0 : 0
    return launched > 0 && r.startedAt >= launched - 60_000
  }

  // The listing of what git does not track, applied to the register: new paths put down to the jobs working since the
  // last listing (`first`: the job whose start or end asked for it, put first). The very first listing is the backfill.
  async function listNow(project: LifeProject, first?: string): Promise<void> {
    const had = scanning.get(project.id)
    if (had) {
      await had
      if (!first) return
    }
    const run = (async () => {
      const listing = await d.list(project.path)
      if (!listing) return // git could not list it: nothing is decided from silence
      const reg = core.readRegister(project.path)
      const since = reg.scanAt ?? 0
      const runs = d.runs(project.id)
      const now = d.now()
      const active = runs
        .filter((r) => r.startedAt <= now && (!r.endedAt || r.endedAt >= since))
        .sort((a, b) => (a.id === first ? -1 : b.id === first ? 1 : b.startedAt - a.startedAt))
        .map((r) => ({ id: r.id, ...metaOf(project.id, r.id) }))
      const backfill = !reg.backfillAt
      const r = core.applyListing(project.path, listing, { now: d.now, name: project.name, projectId: project.id, ...(backfill ? { backfill: true } : { active }) })
      if (r.added || r.tracked || r.gone) log(`${project.name}: listing (${backfill ? 'backfill' : first ? 'job' : 'look'}): ${r.added} new, ${r.tracked} saved in git, ${r.gone} gone`)
    })()
    scanning.set(project.id, run)
    try {
      await run
    } finally {
      if (scanning.get(project.id) === run) scanning.delete(project.id)
    }
  }

  const api = {
    jobOpenIn,
    metaOf,
    isReviewer,
    listNow,

    // A job started (SubagentStart): its row, and a listing so what it makes with a shell is told from what was there.
    async jobStarted(projectId: string, job: string): Promise<void> {
      const p = projectOf(projectId)
      if (!p) return
      try {
        core.beat(p.path, job, metaOf(projectId, job), { now: d.now, name: p.name, projectId })
        beats.set(job, d.now())
        await listNow(p)
      } catch (e) {
        log(`${p.name}: job start ${job}: ${(e as Error).message}`)
      }
    },

    // A step wrote a file (Write, Edit, MultiEdit, NotebookEdit): on the register when the step made it.
    stepWrote(projectId: string, job: string, abs: string, created: boolean, placeCreated = created): RegisterEntry | null {
      const p = projectOf(projectId)
      if (!p) return null
      try {
        const e = core.noteMade(p.path, { abs, kind: 'file', via: 'tool', created, placeCreated, job, ...metaOf(projectId, job) }, { now: d.now, name: p.name, projectId })
        beats.set(job, d.now())
        return e
      } catch (e) {
        log(`${p.name}: note ${abs}: ${(e as Error).message}`)
        return null
      }
    },

    // Any step: the job's heartbeat (written at most every five minutes, and only for jobs on the register).
    stepRan(projectId: string, job: string): void {
      const now = d.now()
      if (now - (beats.get(job) ?? 0) < BEAT_EVERY_MS) return
      const p = projectOf(projectId)
      if (!p || !core.hasRegister(p.path)) return
      const reg = core.readRegister(p.path)
      if (!reg.jobs[job]) return
      beats.set(job, now)
      try {
        core.beat(p.path, job, {}, { now: d.now, name: p.name, projectId })
      } catch {
        // Busy: the next step beats.
      }
    },

    // Every ending, whatever it was: the register's open jobs against Evani.App's list of jobs. A job that has ended is
    // listed once more (what its shell made) and closed through the one end step; a running one beats.
    async reconcile(projectId: string): Promise<{ closed: string[]; carried: string[] }> {
      const out = { closed: [] as string[], carried: [] as string[] }
      const p = projectOf(projectId)
      if (!p || !core.hasRegister(p.path)) return out
      const runs = d.runs(projectId)
      const jobOpen = jobOpenIn(projectId)
      const now = d.now()
      const reg = core.readRegister(p.path)
      for (const job of Object.values(reg.jobs)) {
        const r = runs.find((x) => x.id === job.id)
        const carrier = runs.filter((x) => x.continues === job.id).sort((a, b) => b.startedAt - a.startedAt)[0]
        if (job.closedAt) {
          // Closed before a carry-on appeared: what it left unsorted goes to the job that carries it on.
          if (carrier && !job.carriedTo) {
            core.closeJob(p.path, job.id, job.how ?? 'handed-over', { jobOpen, carriedTo: carrier.id, waitDays: settings().waitDays }, { now: d.now, name: p.name, projectId })
            out.carried.push(job.id)
          }
          continue
        }
        if (isOrchestratorJob(job.id)) {
          if (!jobOpen(job.id)) {
            core.closeJob(p.path, job.id, 'finished', { jobOpen, waitDays: settings().waitDays }, { now: d.now, name: p.name, projectId })
            out.closed.push(job.id)
          }
          continue
        }
        if (!r) continue // not known (any more): the daily sweep closes it once it has been quiet past the heartbeat
        if (silent(r, now)) {
          await listNow(p, job.id)
          core.closeJob(p.path, job.id, 'quiet', { jobOpen, waitDays: settings().waitDays }, { now: d.now, name: p.name, projectId })
          out.closed.push(job.id)
          continue
        }
        if (runOpen(r)) {
          // Running or paused: its sign of life is Evani.App's own word (a paused job is never "quiet").
          const sign = r.paused ? now : Math.max(r.lastAt ?? 0, r.startedAt)
          if (sign > job.beatAt + BEAT_EVERY_MS) core.beat(p.path, job.id, {}, { now: () => sign, name: p.name, projectId })
          continue
        }
        // A hand-over whose carrying job hasn't started yet: wait for it (the sweep closes it if none ever comes).
        if (r.handedOver && !carrier && now - (r.endedAt ?? now) < settings().heartbeatHours * 3_600_000) continue
        await listNow(p, job.id)
        core.closeJob(p.path, job.id, endHowOf(r), { jobOpen, ...(carrier ? { carriedTo: carrier.id } : {}), waitDays: settings().waitDays }, { now: d.now, name: p.name, projectId })
        out.closed.push(job.id)
        if (carrier) out.carried.push(job.id)
      }
      return out
    },

    // The first look at a project: everything git does not track goes on the register as "not reviewed" (what git
    // tracks is kept for good and never needs a review: it is never listed).
    async backfill(projectId: string): Promise<boolean> {
      const p = projectOf(projectId)
      if (!p) return false
      if (core.hasRegister(p.path) && core.readRegister(p.path).backfillAt) return false
      await listNow(p)
      return !!core.readRegister(p.path).backfillAt
    },

    // The daily sweep (in the manner of Cargo's cache clean-up: at most once a day, skipped while another sweep holds
    // its lock, "last ran" written down). Per project: jobs that went quiet are closed, vanished entries get their
    // tombstone, what nobody sorted and whose job has ended gets its class by the rules (expires ttlDays after its job
    // ended, reviewed by "evani-rules": shared/fileRegister.ts rulesReview, so nothing stays overdue and the weekly card
    // has nothing to raise), what was chosen for deletion or ran out goes on the waiting list, sizes are measured, the size warning
    // is raised; what waited its 7 days is handed to Disk clean-up's delete path only where one is wired.
    async dailySweep(force = false): Promise<{ ran: boolean; projects: number }> {
      const now = d.now()
      const ix = core.readIndex(d.indexFile)
      if (!force && ix.sweepAt && now - ix.sweepAt < SWEEP_EVERY_MS) return { ran: false, projects: 0 }
      const release = core.tryHoldLock(`${d.indexFile}.sweep`)
      if (!release) return { ran: false, projects: 0 }
      let n = 0
      try {
      for (const p of d.projects()) {
        if (!core.hasRegister(p.path)) continue
        n++
        try {
          await api.reconcile(p.id)
          const runsKnown = new Set(d.runs(p.id).map((r) => r.id))
          const r = core.sweepRegister(p.path, { jobOpen: jobOpenIn(p.id), jobKnown: (j) => runsKnown.has(j), settings: settings() }, { now: d.now, name: p.name, projectId: p.id })
          if (d.sizeOf) await api.measure(p)
          if (r.due.length && d.deleteDue) await d.deleteDue(p, r.due)
          const counts = countsOf(core.readRegister(p.path), d.now())
          if (overSizeLimit(counts, settings())) {
            const k = p.path.toLowerCase()
            const warned = core.readIndex(d.indexFile).sizeWarned?.[k] ?? 0
            if (now - warned >= 7 * 86_400_000) {
              const w = sizeWarningWords(p.name, counts.jobBytes, settings().sizeLimitGb)
              d.raise?.({ key: `register-size:${k}:${weekKey(now)}`, projectId: p.id, ...w, fyi: true })
              core.updateIndex(d.indexFile, (x) => {
                x.sizeWarned = { ...(x.sizeWarned ?? {}), [k]: now }
              })
            }
          }
          if (r.quiet.length || r.gone || r.waiting || r.sorted) log(`${p.name}: sweep: ${r.quiet.length} quiet jobs closed, ${r.gone} gone, ${r.sorted} sorted by the rules (${TTL_DAYS_DEFAULT} days after their job ended), ${r.waiting} on the waiting list, ${r.due.length} past their 7 days`)
        } catch (e) {
          log(`${p.name}: sweep: ${(e as Error).message}`)
        }
      }
      core.updateIndex(d.indexFile, (x) => {
        x.sweepAt = now
      })
      } finally {
        release()
      }
      return { ran: true, projects: n }
    },

    // Sizes for entries not measured in the last day (bounded by sizeOf itself).
    async measure(p: LifeProject): Promise<number> {
      if (!d.sizeOf) return 0
      const now = d.now()
      const reg = core.readRegister(p.path)
      const todo = Object.values(reg.entries).filter((e) => !e.tracked && e.retention !== 'keep-for-good' && (!e.sizedAt || now - e.sizedAt > 86_400_000)).slice(0, 400)
      const sizes: { key: string; bytes: number }[] = []
      for (const e of todo) {
        const abs = core.absOf(p.path, e.path)
        const b = abs ? await d.sizeOf(abs) : null
        if (b !== null) sizes.push({ key: e.path, bytes: b })
      }
      if (!sizes.length) return 0
      core.updateRegister(p.path, (r, t) => {
        for (const s of sizes) {
          const e = r.entries[s.key.toLowerCase()] ?? r.entries[s.key]
          if (e) {
            e.bytes = s.bytes
            e.sizedAt = t
          }
        }
      }, { now: d.now, name: p.name, projectId: p.id })
      return sizes.length
    },

    // The weekly card: exactly one per week, the first time Evani.App opens (or looks) on a Monday with something
    // overdue; a week whose Monday the app missed gets it at its first open that week. Returns the card it raised.
    weeklyCheck(): LifeCard | null {
      const now = d.now()
      const ix = core.readIndex(d.indexFile)
      const across = core.overdueAcross(ix)
      const due = weeklyDue(ix.weekly, now, across.total)
      if (!due.raise) return null
      const byId = new Map(d.projects().map((p) => [p.path.toLowerCase(), p]))
      const named = across.projects.map((x) => ({ ...x, project: byId.get(x.root.toLowerCase()) })).filter((x) => x.project)
      if (!named.length) return null
      const shown = d.shownProject?.()
      const host = named.find((x) => x.project!.id === shown)?.project ?? named[0].project!
      const words = weeklyCardWords(across.total, named.map((x) => ({ name: x.project!.name, overdue: x.overdue })))
      const card: LifeCard = { key: `register-week:${due.week}`, projectId: host.id, ...words }
      core.updateIndex(d.indexFile, (x) => {
        x.weekly = { ...x.weekly, lastWeek: due.week, lastCardAt: now }
      })
      d.raise?.(card)
      return card
    },

    // The owner's answer on the weekly card. "Launch clean-up reviewer": one reviewer worker on the cheapest model
    // switched on (Haiku, else Sonnet). "Skip" (or Dismiss): nothing; the entries wait for next week's card.
    weeklyAnswer(key: string, picked: number | null): { started?: string; why?: string } {
      if (!key.startsWith('register-week:')) return {}
      const now = d.now()
      if (picked !== 0) {
        core.updateIndex(d.indexFile, (x) => {
          x.weekly = { ...x.weekly, lastAnswer: 'skip', lastAnswerAt: now }
        })
        return { why: 'skipped' }
      }
      const worker = cheapestReviewer(d.reviewerWorkers?.() ?? [])
      if (!worker) return { why: 'Neither Haiku nor Sonnet is switched on in Settings, so no low-cost reviewer can start.' }
      const ix = core.readIndex(d.indexFile)
      const across = core.overdueAcross(ix)
      const byRoot = new Map(d.projects().map((p) => [p.path.toLowerCase(), p]))
      const named = across.projects.map((x) => ({ name: byRoot.get(x.root.toLowerCase())?.name ?? path.basename(x.root), overdue: x.overdue, id: byRoot.get(x.root.toLowerCase())?.id }))
      const host = named.find((x) => x.id)?.id
      if (!host) return { why: 'No project has anything left to sort.' }
      core.updateIndex(d.indexFile, (x) => {
        x.weekly = { ...x.weekly, lastAnswer: 'launch', lastAnswerAt: now }
      })
      d.startReviewer?.(host, worker, reviewerBrief(named, worker))
      return { started: worker }
    }
  }
  return api
}

export type RegisterLife = ReturnType<typeof createRegisterLife>
