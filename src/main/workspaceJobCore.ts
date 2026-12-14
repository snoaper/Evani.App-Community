import { createHash, randomUUID } from 'node:crypto'
import { investigationOnly } from '../shared/workspaceQuestion'

export type JobMode = 'text' | 'read' | 'write'
export interface JobRequest {
  project: string
  mode: JobMode
  title: string
  worker?: string
  model?: string
  temporary?: boolean
}
type JobState = 'starting' | 'running' | 'stopping' | 'succeeded' | 'failed' | 'cancelled' | 'unconfirmed'
export interface RoutedJob extends JobRequest {
  id: string
  fingerprint: string
  state: JobState
  updatedAt: number
  agentId?: string
  resumeAfter?: number
  result?: string
}

export interface WorkspaceJobDeps {
  save(rows: RoutedJob[]): Promise<void>
  start(job: RoutedJob, prompt: string, controls: { signal: AbortSignal; claim(agentId: string): void }): Promise<string | undefined>
  observe(job: RoutedJob): { state: JobState; result?: string; endedAt?: number } | undefined
  cancel(job: RoutedJob): Promise<void>
  checkResume?(job: RoutedJob): Promise<void>
  resume(job: RoutedJob, prompt: string, current: () => boolean): Promise<void>
  safeMessage(message: string): string
}

const live = (state: JobState) => state === 'starting' || state === 'running' || state === 'stopping'
const TEMPORARY_RESULT_MS = 10 * 60_000

export function createWorkspaceJobs(d: WorkspaceJobDeps, saved: RoutedJob[]) {
  const jobs = new Map(saved.filter(job => !job.temporary).map((job) => [job.id, live(job.state) ? { ...job, state: 'unconfirmed' as const } : job]))
  const executing = new Map<string, AbortController>()
  const resuming = new Set<string>()
  let writing = Promise.resolve()

  const save = () => {
    const snapshot = [...jobs.values()].filter(job => !job.temporary).map(job => ({ ...job }))
    const result = writing.then(() => d.save(snapshot))
    writing = result.catch(() => {})
    return result
  }
  const update = (id: string, change: Partial<RoutedJob>) => {
    const job = { ...find(id), ...change, updatedAt: Date.now() }
    jobs.set(id, job)
    if (job.temporary) {
      if (!live(job.state)) {
        setTimeout(() => {
          if (jobs.get(id) === job) jobs.delete(id)
        }, TEMPORARY_RESULT_MS).unref()
      }
      return Promise.resolve()
    }
    return save()
  }
  const find = (id: string): RoutedJob => {
    const job = jobs.get(id)
    if (!job) throw Error('There is no Evani runner job with that ID.')
    return job
  }
  const error = (e: unknown) => d.safeMessage(e instanceof Error ? e.message : 'The job failed.')
  const view = (job: RoutedJob) => {
    // The old turn may still say "ended" until its continuation has been accepted.
    const observation = job.agentId && !resuming.has(job.id) && (live(job.state) || job.state === 'unconfirmed') ? d.observe(job) : undefined
    const { fingerprint: _fingerprint, resumeAfter, ...visible } = job
    // On reconnect, a stale success from the previous turn must never confirm
    // the new message or make an ambiguous continuation eligible for replay.
    if (resumeAfter && observation?.endedAt && observation.endedAt <= resumeAfter) return visible
    return observation ? { ...visible, state: observation.state, result: observation.result } : visible
  }

  async function run(id: string, prompt: string, started: Promise<void>): Promise<void> {
    const controller = new AbortController()
    executing.set(id, controller)
    try {
      await started
      controller.signal.throwIfAborted()
      const answer = await d.start(find(id), prompt, {
        signal: controller.signal,
        claim(agentId) { void update(id, { agentId }).catch(() => controller.abort()) }
      })
      if (controller.signal.aborted) {
        if (find(id).agentId) await d.cancel(find(id))
        await update(id, { state: find(id).agentId ? 'stopping' : 'cancelled' })
      } else {
        await update(id, find(id).agentId ? { state: 'running' } : { state: 'succeeded', result: d.safeMessage(answer ?? '') })
      }
    } catch (e) {
      const job = find(id)
      // If the adapter registered a run and then lost the answer, its persisted thread decides the outcome.
      await update(id, { state: job.agentId ? 'unconfirmed' : controller.signal.aborted ? 'cancelled' : 'failed', result: error(e) }).catch(() => {})
    } finally { executing.delete(id) }
  }

  return {
    async submit(request: JobRequest, prompt: string, id: string = randomUUID()) {
      if (request.temporary && request.mode === 'write') throw Error('Temporary sessions can only read or answer questions.')
      if (request.mode === 'write' && investigationOnly(prompt)) throw Error('Use read mode for an investigation-only request.')
      const fingerprint = createHash('sha256').update(JSON.stringify([request, prompt])).digest('hex')
      const prior = jobs.get(id)
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw Error('This request ID already belongs to a different job.')
        await writing
        return view(find(id))
      }
      jobs.set(id, { ...request, id, fingerprint, state: 'starting', updatedAt: Date.now() })
      const registered = request.temporary ? Promise.resolve() : save()
      void run(id, prompt, registered)
      await registered
      return view(find(id))
    },
    status(id: string) { return view(find(id)) },
    async cancel(id: string) {
      const job = find(id)
      if (!live(view(job).state) && view(job).state !== 'unconfirmed') return view(job)
      executing.get(id)?.abort()
      await update(id, { state: 'stopping' })
      if (job.agentId && !executing.has(id)) await d.cancel(job)
      return view(find(id))
    },
    async resume(id: string, prompt: string) {
      if (investigationOnly(prompt)) throw Error('Use a new read job for an investigation-only request.')
      const job = find(id)
      const observed = job.agentId && d.observe(job)
      const previous = view(job)
      if (job.mode !== 'write' || !observed || !observed.endedAt || executing.has(id) || resuming.has(id) || live(previous.state) || previous.state === 'unconfirmed') {
        throw Error('Evani needs a confirmed, settled worker session before it can resume this job.')
      }
      resuming.add(id)
      const current = () => find(id).state === 'starting'
      try {
        await d.checkResume?.(job)
        if (find(id) !== job || d.observe(job)?.endedAt !== observed.endedAt) throw Error('The saved worker changed. Check its current status before continuing.')
        await update(id, { state: 'starting', resumeAfter: observed.endedAt, result: undefined })
        if (!current()) throw Error('The continuation was cancelled.')
        await d.resume(job, prompt, current)
        if (current()) await update(id, { state: 'running' })
      } catch (e) {
        if (find(id) === job) throw e
        if (current()) await update(id, { state: 'unconfirmed', result: error(e) })
      } finally {
        resuming.delete(id)
      }
      return view(find(id))
    }
  }
}
