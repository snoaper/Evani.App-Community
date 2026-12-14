// Owner-approved admin work on the phone (SAFE-33, src/shared/adminJobs.ts): the PC's waiting admin approvals and live
// job yeses (the event adminApproval:update, and admin.list on each connection), the owner's Yes or No (admin.decide)
// and Stop on a live yes (admin.stop). An older PC refuses admin.list: nothing shows. No React, no DOM: tests run it in Node.
//
//   - S4 (18 Nov review): the card shown is the first waiting one. When it changes (the one before was answered on the
//     PC, ran out or was called off), its buttons wait ADMIN_PHONE_ARM_MS before a tap counts, so a tap meant for the
//     card before never answers the new one. `armedIn` says how long is left; `decide` refuses a tap before then.
//   - S6: the event carries no command text (it goes to every paired phone, view-only ones too); a waiting command
//     comes as `hidden`, and the phone asks admin.list, which sends it whole only to a phone paired with full access.

import { ADMIN_PHONE_ARM_MS, ADMIN_PHONE_NEW, cleanAdminPhoneList, type AdminPhoneList } from '../../../shared/adminJobs'

export interface AdminClient {
  call(method: string, args?: unknown[]): Promise<unknown>
  on(channel: string, cb: (...args: unknown[]) => void): () => void
}

export function createAdminApprovalStore(client: AdminClient, o: { now?: () => number } = {}) {
  const now = o.now ?? Date.now
  let list: AdminPhoneList = { waiting: [], active: [] }
  let sending = ''
  let error = ''
  // The card shown (the first waiting one) and since when (S4).
  let shown = ''
  let shownAt = 0
  const listeners = new Set<() => void>()
  let snapshot = { list, sending, error, shown, shownAt }
  const changed = () => {
    snapshot = { list, sending, error, shown, shownAt }
    for (const l of [...listeners]) l()
  }
  let version = 0
  const apply = (raw: unknown) => {
    list = cleanAdminPhoneList(raw)
    const first = list.waiting[0]?.id ?? ''
    if (first !== shown) {
      shown = first
      shownAt = now()
    }
    changed()
  }
  async function refresh(): Promise<void> {
    const v = ++version
    try {
      const raw = await client.call('admin.list')
      if (v === version) apply(raw)
    } catch {
      // An older PC doesn't know the call.
    }
  }
  async function act(method: 'admin.decide' | 'admin.stop', projectId: string, id: string, extra?: unknown): Promise<void> {
    if (sending) return
    sending = id
    error = ''
    changed()
    try {
      apply(await client.call(method, extra === undefined ? [projectId, id] : [projectId, id, extra]))
    } catch (e) {
      error = (e as Error)?.message || 'It didn’t go through. Try again.'
      void refresh()
    } finally {
      sending = ''
      changed()
    }
  }
  /** How long before the shown card's buttons count (S4); 0 when they do. */
  const armedIn = (id: string): number => (id && id === shown ? Math.max(0, shownAt + ADMIN_PHONE_ARM_MS - now()) : 0)
  const offs: (() => void)[] = []
  return {
    start(): void {
      if (offs.length) return
      offs.push(
        client.on('adminApproval:update', (l) => {
          version++
          // S6: a waiting command comes without its text; one this phone already has keeps it (a request's command never
          // changes), and admin.list sends a new one to a phone that may answer.
          const known = new Map(list.waiting.filter((w) => w.kind === 'command' && !w.hidden).map((w) => [w.id, w]))
          const next = cleanAdminPhoneList(l)
          apply({ ...next, waiting: next.waiting.map((w) => (w.kind === 'command' && w.hidden && known.has(w.id) ? known.get(w.id)! : w)) })
          if (list.waiting.some((w) => w.kind === 'command' && w.hidden)) void refresh()
        })
      )
      offs.push(client.on('remote:ready', () => void refresh()))
      void refresh()
    },
    stop(): void {
      for (const off of offs.splice(0)) off()
    },
    decide: (projectId: string, id: string, yes: boolean): Promise<void> => {
      // S4: a tap on a card that has only just taken another's place doesn't count.
      if (armedIn(id) > 0) {
        error = ADMIN_PHONE_NEW
        changed()
        return Promise.resolve()
      }
      return act('admin.decide', projectId, id, { verdict: yes ? 'yes' : 'no' })
    },
    stopGrant: (projectId: string, id: string) => act('admin.stop', projectId, id),
    armedIn,
    apply,
    state: () => snapshot,
    subscribe(cb: () => void): () => void {
      listeners.add(cb)
      return () => listeners.delete(cb)
    }
  }
}

export type AdminApprovalStore = ReturnType<typeof createAdminApprovalStore>
