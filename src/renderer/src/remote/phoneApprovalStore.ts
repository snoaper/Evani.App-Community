// Phone approvals on the phone (docs/remote.md "Phone approvals"): the PC's waiting requests (the event
// approval:update, and approvals.list on each connection), each file fetched in pieces over the existing
// sealed calls (approvals.chunk) and held in memory only, and the owner's Approve / Reject
// (approvals.decide). A request the PC no longer lists (answered on any phone, expired, cancelled) is dropped
// here at once: its picture's address is revoked and its bytes let go, so no copy stays on the phone.
// An older PC refuses approvals.list: nothing shows. Separate from the screen viewer: its own calls only.
// No React and no DOM here (the client and the picture addresses are passed in): tests run it in Node.

import { cleanApprovalViews, cleanChunk, type PhoneApprovalView } from '../../../shared/phoneApproval'

export interface ApprovalClient {
  call(method: string, args?: unknown[]): Promise<unknown>
  on(channel: string, cb: (...args: unknown[]) => void): () => void
}

export interface ApprovalItem {
  view: PhoneApprovalView
  state: 'loading' | 'ready' | 'failed'
  received: number // bytes so far
  url?: string // the picture (or file) in memory, while the request waits
  error?: string
  sending?: boolean
}

export interface ApprovalStoreDeps {
  client: ApprovalClient
  makeUrl(bytes: Uint8Array, mime: string): string
  revokeUrl(url: string): void
}

// (atob: every phone browser, and Node for the tests.)
const fromB64 = (s: string): Uint8Array => {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function createApprovalStore(d: ApprovalStoreDeps) {
  const items = new Map<string, ApprovalItem & { bytes?: Uint8Array }>()
  const listeners = new Set<() => void>()
  let snapshot: ApprovalItem[] = []
  const offs: (() => void)[] = []

  const changed = () => {
    snapshot = [...items.values()].map(({ bytes: _b, ...rest }) => ({ ...rest })).sort((a, b) => a.view.createdAt - b.view.createdAt)
    for (const l of [...listeners]) l()
  }

  // The phone's copy goes: the address is revoked and the bytes let go.
  function drop(id: string): void {
    const it = items.get(id)
    if (!it) return
    if (it.url) d.revokeUrl(it.url)
    it.bytes = undefined
    it.url = undefined
    items.delete(id)
  }

  async function fetchFile(id: string): Promise<void> {
    const it = items.get(id)
    if (!it) return
    const { view } = it
    const buf = new Uint8Array(view.size)
    let offset = 0
    try {
      while (offset < view.size) {
        const piece = cleanChunk(await d.client.call('approvals.chunk', [view.projectId, view.id, offset]))
        if (items.get(id) !== it) return // answered or gone meanwhile: nothing kept
        if (!piece || piece.offset !== offset || piece.size !== view.size) throw new Error('The file didn’t arrive in one piece.')
        const bytes = fromB64(piece.data)
        if (!bytes.length || offset + bytes.length > view.size) throw new Error('The file didn’t arrive in one piece.')
        buf.set(bytes, offset)
        offset += bytes.length
        it.received = offset
        changed()
        if (piece.done) break
      }
      if (offset !== view.size) throw new Error('The file didn’t arrive in one piece.')
      if (items.get(id) !== it) return
      it.bytes = buf
      it.url = d.makeUrl(buf, view.mime)
      it.state = 'ready'
    } catch (e) {
      if (items.get(id) !== it) return
      it.state = 'failed'
      it.error = (e as Error)?.message || 'The file couldn’t be fetched.'
    }
    changed()
  }

  // The PC's list, as it stands now: new requests are fetched, gone ones dropped.
  function apply(raw: unknown): void {
    // (Expiry is the PC's to decide, on its own clock: it drops the request and says so. A phone's clock may differ.)
    const list = cleanApprovalViews(raw)
    const live = new Set(list.map((v) => v.id))
    for (const id of [...items.keys()]) if (!live.has(id)) drop(id)
    for (const view of list) {
      if (items.has(view.id)) continue
      items.set(view.id, { view, state: 'loading', received: 0 })
      void fetchFile(view.id)
    }
    changed()
  }

  // Each list that comes in is numbered: a list a call asked for applies only if no newer list (a live
  // update) arrived while it was on its way, so a slow answer never takes away a request that just came.
  let version = 0
  const latest = (raw: unknown) => {
    version++
    apply(raw)
  }
  async function asked(call: Promise<unknown>): Promise<void> {
    const v = ++version
    const raw = await call
    if (v === version) apply(raw)
    else void refresh()
  }

  async function refresh(): Promise<void> {
    try {
      const v = ++version
      const raw = await d.client.call('approvals.list')
      if (v === version) apply(raw)
    } catch {
      // An older PC doesn't know the call: nothing to show.
    }
  }

  async function decide(id: string, verdict: 'approve' | 'reject', comment = ''): Promise<void> {
    const it = items.get(id)
    if (!it || it.sending) return
    it.sending = true
    it.error = undefined
    changed()
    try {
      const words = comment.trim()
      await asked(d.client.call('approvals.decide', [it.view.projectId, id, { verdict, ...(words ? { comment: words } : {}) }]))
    } catch (e) {
      const cur = items.get(id)
      if (cur) {
        cur.sending = false
        cur.error = (e as Error)?.message || 'It didn’t go through. Try again.'
      }
      changed()
      // Gone on the PC (answered elsewhere, expired): the next list drops it.
      void refresh()
    }
  }

  return {
    start(): void {
      if (offs.length) return
      offs.push(d.client.on('approval:update', (list) => latest(list)))
      offs.push(d.client.on('remote:ready', () => void refresh()))
      void refresh()
    },
    stop(): void {
      for (const off of offs.splice(0)) off()
      for (const id of [...items.keys()]) drop(id)
      changed()
    },
    apply: latest,
    refresh,
    decide,
    // Try again after a failed fetch: start over from the PC's list.
    retry(id: string): void {
      drop(id)
      changed()
      void refresh()
    },
    items: (): ApprovalItem[] => snapshot,
    subscribe(cb: () => void): () => void {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    // For tests: how many files (and bytes) this phone holds right now.
    held: (): { files: number; bytes: number; urls: number } => {
      let bytes = 0
      let urls = 0
      for (const it of items.values()) {
        bytes += it.bytes?.length ?? 0
        if (it.url) urls++
      }
      return { files: items.size, bytes, urls }
    }
  }
}

export type ApprovalStore = ReturnType<typeof createApprovalStore>
