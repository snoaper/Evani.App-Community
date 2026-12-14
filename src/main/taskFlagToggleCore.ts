// Switching Research or QQloop on for a running task, after the owner confirmed the task card's
// dialog (src/shared/taskFlagToggle.ts has the rules and words; taskFlagToggle.ts wires it).
//
//   prepare   the switch was clicked: a one-shot ticket for its dialog (nothing changes yet)
//   cancel    the dialog's Cancel: the ticket goes, nothing is sent
//   confirm   the dialog's Confirm: the ticket is used once; the flag goes on and the running
//             worker(s) get one interrupt notice each (the queue's steer, never a kill)
//   landed    a researcher finished: if it is the one a confirmed Research switch asked for, its
//             report goes to the task's running worker(s) as a message
//
// Electron-free: everything it touches comes in as deps, so tests drive it with stubs.

import type { SubmittedRequest } from '../shared/submittedRequest'
import type { PromptStageView } from '../shared/promptStages'
import type { QQTask } from '../shared/qqLoop'
import {
  confirmCopy, createFlagTickets, flagIsOn, isTaskFlag, qqOnWorkerText, researchOnWorkerText, researchOrchestratorText,
  researchReportWorkerText, researchToken, researcherMatches, type TaskFlag, type TaskFlagToggle, type TaskFlagToggles
} from '../shared/taskFlagToggle'

export interface FlagRuntime {
  view(r: SubmittedRequest): PromptStageView | undefined
  toggles(r: SubmittedRequest): TaskFlagToggles | undefined
  setToggle(r: SubmittedRequest, flag: TaskFlag, toggle: TaskFlagToggle): void
  enableQQ(r: SubmittedRequest, qq: { id: string; task: QQTask; defaultCap?: number; briefCap?: number | null }): boolean
  liveWorkers(r: SubmittedRequest): string[]
  recordOf(r: SubmittedRequest): { job: string; state: string; replyFinished: boolean; title?: string; cardId?: string } | undefined
  researchAsked(projectId: string): { request: SubmittedRequest; toggle: TaskFlagToggle }[]
}

export interface PriorArtLanded { file?: string; topic?: string; findings?: { title: string; url?: string; borrow?: string; licence?: string }[]; recommendation?: string }

export interface FlagToggleDeps {
  runtime(): FlagRuntime | undefined
  // The saved request a card's key (promptGroups.ts promptKey) names, in this project only.
  request(projectId: string, key: string): SubmittedRequest | undefined
  issueQQ(projectId: string, cardId: string, original: string): string
  qqTask(projectId: string, id: string): QQTask | undefined
  defaultCap(): number
  briefCap(text: string): number | null
  // The project's current QQ task follows when this request's job is the active one.
  followQQ(projectId: string, job: string, qqTaskId: string): void
  // Evani.App's own notice to a running worker, as a steer (delivered at its next step).
  toWorker(projectId: string, agentId: string, text: string): Promise<unknown>
  // Evani.App's own notice to the orchestrator, on this request's job.
  toOrchestrator(projectId: string, text: string, o: { job: string; shown: string; mode: 'steer' | 'queue' }): void
  // A finished researcher's original brief (its first prompt), or null.
  brief(projectId: string, agentId: string): string | null
  now(): number
  newId(): string
  log?(line: string): void
}

export type ConfirmResult = { ok: true; flag: TaskFlag; interrupted: number; failed: number } | { ok: false; why: string }

const FINISHED = 'This task has finished, so it can no longer be switched on.'

export function createTaskFlagToggles(d: FlagToggleDeps) {
  const tickets = createFlagTickets({ now: d.now, newId: d.newId })
  const busy = new Set<string>()

  function current(projectId: string, key: string) {
    const rt = d.runtime()
    const request = rt ? d.request(projectId, key) : undefined
    if (!rt || !request || request.projectId !== projectId) return { why: 'That task is no longer available.' } as const
    const view = rt.view(request), rec = rt.recordOf(request)
    if (!view || !rec) return { why: 'That task has no saved settings to change.' } as const
    const workers = rt.liveWorkers(request)
    const running = workers.length > 0 || ((rec.state === 'queued' || rec.state === 'running') && !rec.replyFinished)
    return { rt, request, view, rec, workers, running } as const
  }

  // Why it can't be switched on now, or null.
  function refusal(c: ReturnType<typeof current>, flag: TaskFlag): string | null {
    if ('why' in c) return c.why ?? 'That task is no longer available.'
    if (!c.running) return FINISHED
    if (flagIsOn(c.view, flag) || c.rt.toggles(c.request)?.[flag]) return `${flag === 'qq' ? 'QQ' : 'Research'} is already on for this task.`
    return null
  }

  return {
    // The switch was clicked: the dialog's one-shot ticket. Nothing is changed or sent.
    prepare(projectId: unknown, key: unknown, flag: unknown): { ticket: string; flag: TaskFlag; copy: ReturnType<typeof confirmCopy> } {
      if (typeof projectId !== 'string' || typeof key !== 'string' || !isTaskFlag(flag)) throw Error('That switch is not available.')
      const why = refusal(current(projectId, key), flag)
      if (why) throw Error(why)
      const t = tickets.open(projectId, key, flag)
      return { ticket: t.id, flag, copy: confirmCopy(flag) }
    },

    cancel(ticket: unknown): void { tickets.cancel(ticket) },

    // The dialog's Confirm. The ticket is used up first, so a second Confirm does nothing.
    async confirm(projectId: unknown, ticket: unknown): Promise<ConfirmResult> {
      const t = tickets.take(ticket, projectId)
      if (!t) return { ok: false, why: 'That confirmation has already been used or has expired. Click the switch again.' }
      const lock = `${t.projectId}\n${t.key}\n${t.flag}`
      if (busy.has(lock)) return { ok: false, why: 'It is already being switched on.' }
      const c = current(t.projectId, t.key)
      const why = refusal(c, t.flag)
      if (why || 'why' in c) return { ok: false, why: why ?? 'That task is no longer available.' }
      busy.add(lock)
      try {
        const { rt, request, rec, workers } = c
        const title = rec.title || request.text
        const at = d.now()
        if (t.flag === 'qq') {
          const id = d.issueQQ(t.projectId, rec.cardId || `task-card-${d.newId()}`, request.text)
          const task = d.qqTask(t.projectId, id)
          if (!task?.enabled) return { ok: false, why: 'QQ could not be switched on. Nothing was changed.' }
          rt.enableQQ(request, { id, task, defaultCap: d.defaultCap(), briefCap: d.briefCap(request.text) })
          rt.setToggle(request, 'qq', { at, workerIds: [...workers] })
          d.followQQ(t.projectId, rec.job, id)
        } else {
          const token = d.newId().replace(/[^\w-]/g, '').slice(0, 12) || String(at)
          rt.setToggle(request, 'research', { at, workerIds: [...workers], token, state: 'asked' })
          d.toOrchestrator(t.projectId, researchOrchestratorText({ title, request: request.text, token: researchToken(token), workerIds: workers }),
            { job: rec.job, shown: `Research switched on for "${title.slice(0, 80)}": starting a researcher`, mode: 'steer' })
        }
        // One interrupt notice per running worker, through the queue's steer (its next step).
        let interrupted = 0, failed = 0
        for (const id of workers) {
          const text = t.flag === 'qq' ? qqOnWorkerText({ title, others: workers.length - 1 }) : researchOnWorkerText({ title })
          try { await d.toWorker(t.projectId, id, text); interrupted++ } catch (e) { failed++; d.log?.(`notice to ${id} failed: ${(e as Error).message}`) }
        }
        return { ok: true, flag: t.flag, interrupted, failed }
      } finally { busy.delete(lock) }
    },

    // The orchestrator's Agent call for a researcher whose prompt carries a Research switch's line:
    // the worker it is for (so its Prior art card is closed from the start: the worker builds from it).
    callerFor(projectId: string, prompt: string): string | undefined {
      const rt = d.runtime()
      if (!rt || !prompt) return undefined
      for (const { request, toggle } of rt.researchAsked(projectId)) {
        if (toggle.token && prompt.includes(researchToken(toggle.token))) return rt.liveWorkers(request)[0] ?? toggle.workerIds[0]
      }
      return undefined
    },

    // A researcher finished. Its report goes to the running worker(s) of the task whose switch asked
    // for it (matched by the line in its brief), once; the task's switch then reads "delivered".
    async landed(projectId: string, researcherId: string, report: PriorArtLanded | null, raw: string): Promise<boolean> {
      const rt = d.runtime()
      if (!rt) return false
      const asked = rt.researchAsked(projectId)
      if (!asked.length) return false
      const brief = d.brief(projectId, researcherId)
      const hit = asked.find(a => researcherMatches(a.toggle, brief))
      if (!hit) return false
      const text = researchReportWorkerText({ ...(report ?? {}), raw })
      rt.setToggle(hit.request, 'research', { ...hit.toggle, state: 'delivered', researcherId, deliveredAt: d.now(), ...(report?.file ? { file: report.file } : {}) })
      const workers = rt.liveWorkers(hit.request)
      if (!workers.length) {
        // The task's workers have finished meanwhile: the orchestrator gets it, so it isn't lost.
        const rec = rt.recordOf(hit.request)
        d.toOrchestrator(projectId, `${text}\n(The workers on this task have finished; use it if more work follows on this task.)`, { job: rec?.job ?? '', shown: 'Prior art report for a task whose workers had finished', mode: 'queue' })
        return true
      }
      for (const id of workers) {
        try { await d.toWorker(projectId, id, text) } catch (e) { d.log?.(`report to ${id} failed: ${(e as Error).message}`) }
      }
      return true
    },

    pendingTickets: () => tickets.size()
  }
}
