// Completed jobs share a single background lane. A burst of worker-end
// events never launches parallel scans or locks all the project's tools.
// The ordinary sweep picks up anything missed on exit or beyond this bound.
type Finished = { projectId: string; job: string }
type JobCleanupDeps = {
  busy: () => boolean
  run: (projectId: string, job: string) => Promise<unknown>
  later: (delay: number, run: () => void) => void
  log: (msg: string) => void
}

export function createJobCleanupQueue(d: JobCleanupDeps) {
  const pending = new Map<string, Finished>()
  let scheduled = false
  let running = ''
  function schedule(ms: number) {
    if (scheduled || running || !pending.size) return
    scheduled = true
    d.later(ms, () => { scheduled = false; void next() })
  }
  async function next() {
    if (running || !pending.size) return
    let delay = 1_000
    try {
      if (d.busy()) { delay = 60_000; return }
      const [key, request] = pending.entries().next().value!
      pending.delete(key)
      running = key
      await d.run(request.projectId, request.job)
    } catch (error) {
      delay = 60_000
      d.log(`disk clean-up: job files deferred to the next sweep (${(error as Error).message})`)
    } finally {
      running = ''
      schedule(delay)
    }
  }
  return {
    add(projectId: string, job: string) {
      if (!projectId || !job) return
      const key = JSON.stringify([projectId, job])
      if (running === key || pending.has(key) || pending.size >= 500) return
      pending.set(key, { projectId, job })
      schedule(1_000)
    },
    size: () => pending.size + Number(!!running)
  }
}

let queue: ReturnType<typeof createJobCleanupQueue> | undefined
export function installJobCleanup(d: JobCleanupDeps): void {
  queue = createJobCleanupQueue(d)
}
export function noteCompletedJob(projectId: string, job: string): void {
  queue?.add(projectId, job)
}
