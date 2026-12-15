import type { ProjectActivity } from '../../shared/types'

type Read = (id: string) => Promise<ProjectActivity>
type Publish = (id: string, value: ProjectActivity) => void

// Threads and the mention pickers can mount together. Share only the pending
// snapshot for the same project in this window. A later read always goes to main.
export function shareActivityReads(read: Read): Read {
  const pending = new Map<string, Promise<ProjectActivity>>()
  return id => {
    const existing = pending.get(id)
    if (existing) return existing
    const request = read(id).finally(() => pending.delete(id))
    pending.set(id, request)
    return request
  }
}

export const initialActivity = shareActivityReads(id => window.api.getActivity(id))

// Per window mount. Live events supersede a snapshot, including before the
// frame containing that event commits. A failed project stays retryable.
export function createActivityLoader(read: Read, publish: Publish) {
  const seen = new Set<string>()
  const pending = new Set<string>()
  let closed = false

  function changed(id: string, value: ProjectActivity) {
    if (closed) return
    seen.add(id)
    publish(id, value)
  }

  async function ensure(id: string) {
    if (closed || seen.has(id) || pending.has(id)) return
    pending.add(id)
    try {
      const value = await read(id)
      if (!seen.has(id)) changed(id, value)
    } catch (error) {
      // A project may disappear between listing it and loading its threads.
      if (!closed && !seen.has(id)) console.warn('Could not load project activity', error)
    } finally { pending.delete(id) }
  }

  async function start(projects: readonly { id: string }[], selected?: string | null) {
    // Prioritise the current project without queuing a whole library of IPC
    // calls ahead of a click. A new selection can start its own read now.
    if (selected && projects.some(p => p.id === selected)) void ensure(selected)
    for (const { id } of projects) {
      if (closed) break
      if (id !== selected) await ensure(id)
    }
  }

  return { ensure, start, changed, close() { closed = true } }
}
