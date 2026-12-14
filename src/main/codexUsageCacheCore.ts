import type { CodexModel, CodexUsage } from '../shared/providers'
import { codexUsageNeedsRefresh, mergeCodexUsage } from '../shared/codexUsage'

type Reading = { usage: CodexUsage; models: CodexModel[]; modelsStatus?: 'ready' | 'error' | 'unknown' }

// One bounded read per account. A late read cannot overwrite a newer live event,
// and removal/sign-out invalidates in-flight reads as well as cached readings.
export function createCodexUsageCache(now: () => number) {
  const values = new Map<string, Reading>()
  const versions = new Map<string, number>()
  const pending = new Map<string, Promise<void>>()
  const attempted = new Map<string, number>()
  const bump = (id: string) => versions.set(id, (versions.get(id) ?? 0) + 1)
  return {
    get: (id: string) => values.get(id),
    delete(id: string) { bump(id); values.delete(id); attempted.delete(id) },
    note(id: string, usage: CodexUsage) {
      const previous = values.get(id)
      const merged = mergeCodexUsage(previous?.usage, usage)
      if (merged === previous?.usage) return
      values.set(id, { usage: merged, models: previous?.models ?? [], modelsStatus: previous?.modelsStatus ?? 'unknown' })
    },
    read(id: string, force: boolean, fetch: () => Promise<Reading>): Promise<void> {
      const busy = pending.get(id)
      if (busy) return busy
      if (!force && values.get(id)?.modelsStatus === 'ready' && !codexUsageNeedsRefresh(values.get(id)?.usage, now())) return Promise.resolve()
      // A fresh usage notification is not a model catalogue. Retry discovery,
      // but bound automatic reads while a provider is failing; Check bypasses this.
      if (!force && attempted.has(id) && now() - attempted.get(id)! < 30_000) return Promise.resolve()
      const version = versions.get(id) ?? 0
      const startedAt = now()
      attempted.set(id, startedAt)
      const p = Promise.resolve().then(fetch).then((r) => {
        if ((versions.get(id) ?? 0) !== version) return
        const previous = values.get(id)
        const usage = { ...r.usage, at: startedAt, checkedAt: startedAt }
        const modelsStatus = r.modelsStatus ?? (r.usage.stale ? 'error' : r.models.length ? 'ready' : 'unknown')
        const models = modelsStatus === 'ready' ? r.models : previous?.models ?? []
        if (previous && previous.usage.at > startedAt) {
          values.set(id, { usage: previous.usage, models, modelsStatus })
          return
        }
        if (usage.stale && previous) {
          values.set(id, { usage: { ...previous.usage, stale: true, reason: usage.reason,
            ...(usage.blocked ? { blocked: usage.blocked, blockKind: usage.blockKind } : {}) }, models, modelsStatus })
        } else values.set(id, { usage, models, modelsStatus })
      }).catch(() => {
        if ((versions.get(id) ?? 0) !== version) return
        const previous = values.get(id)
        values.set(id, { usage: { ...(previous?.usage ?? { at: startedAt, windows: [] }), stale: true, reason: 'Codex couldn’t read usage just now. Try Check again.' }, models: previous?.models ?? [], modelsStatus: 'error' })
      }).finally(() => pending.delete(id))
      pending.set(id, p)
      return p
    }
  }
}
