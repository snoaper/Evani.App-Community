// Project sync's use of Evani.Link (docs/sync-with-link-contract.md; Evani.Link's API notes, section 9): app
// messages (thread entries, offers and claims) and app files (bundles), over Evani.Link's existing pairing and
// transport. No new network transport. Electron-free. `makeSyncLink` talks to the real agent through a checked
// client (scripts/linkPipe.mjs makeCheckedClient); `createStubNet` is a stand-in of the same routes for tests, with
// simulated PCs, links that drop and messages that wait (tests/syncRunOnce.test.mjs). The stand-in answers as the
// contract says, refusals included, so a client that leans on something the real agent doesn't do fails its tests.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { HEX32, PC_ID, SHA256, SYNC_CHANNEL, SYNC_LIMITS, pcName } from '../shared/projectSync'

// One request to the agent (PairClient in linkPairCore.ts): rejects with { status, code, message }.
export interface LinkCall {
  call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', route: string, body?: unknown): Promise<any>
}

export interface SyncPeer {
  id: string
  name: string
  linked: boolean // link "ready"
  sameNetwork: boolean
  version: string // its Evani.Link version
  mains: boolean
  cpuFreePercent: number
  // Evani.Link checked, on the link that is up now, that PC's signed proof that it is signed in to this PC's own Evani
  // account (SPEC 2.3, made by the account service: something that PC can't make up). `account_proof: "verified"`
  // in GET /v1/peers (docs/sync-with-link-contract.md, section 5). false when Evani.Link doesn't say so, including
  // its preview's stand-in proofs: nothing that rests on "the same account" is then done (re-review 4, SF-3).
  accountProof: boolean
}

export interface InMessage {
  seq: number
  from: string // the pinned device key of the link it came in on (stamped by the agent, never by the sender)
  id: string
  body: string
}

export interface FileState {
  id: string
  direction: 'sent' | 'received'
  peer: string
  size: number
  sha256: string
  state: 'queued' | 'sending' | 'receiving' | 'done' | 'failed' | 'cancelled'
  path: string // only a received file that is done
  failed: string // why, '' when it didn't
}

// Evani.Link's own limits (its API notes, 9.1): the stand-in keeps them, and the client stays inside them.
export const LINK_LIMITS = {
  bodyBytes: 262_144, // one message body
  outboxMessages: 4_096, // per (computer, channel)
  outboxBytes: 64 * 1024 * 1024,
  answerBytes: 768 * 1024, // the bodies of one GET answer, as JSON
  answerMessages: 500,
  waitMs: 25_000,
  fileBytes: 4 * 1024 * 1024 * 1024,
  expectations: 64, // open at a time, per channel
  expectedBytes: 16 * 1024 * 1024 * 1024,
  expectationMs: 24 * 3600_000
} as const

const CHANNEL = /^[a-z0-9][a-z0-9._-]{0,31}$/
const DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/
export const channelOk = (c: unknown): c is string => typeof c === 'string' && CHANNEL.test(c) && !c.endsWith('.') && !DEVICE.test(c)
// A file to send: a plain name in the agent's `out` folder.
export const fileNameOk = (f: unknown): f is string => typeof f === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(f) && !f.startsWith('.') && !f.includes('..') && !DEVICE.test(f.toLowerCase())

// Why sync can't talk to Evani.Link right now (src/shared/projectSync.ts SyncProblem), or null.
export type LinkProblem = 'not-running' | 'unsafe' | 'old-link' | 'needs-premium' | 'link-refused'
export function linkProblemOf(e: unknown): LinkProblem | null {
  const err = e as { status?: number; code?: string } | null
  if (!err || typeof err !== 'object') return null
  if (err.code === 'not_our_agent') return 'unsafe'
  if (err.status === 0 || err.code === 'not_running' || err.code === 'agent_changed' || err.code === 'unavailable') return 'not-running'
  if (err.status === 404 && err.code === 'not_found') return 'old-link' // this agent has no /v1/app routes yet
  if (err.status === 405) return 'old-link'
  if (err.code === 'premium_needed') return 'needs-premium'
  if (err.status === 403 || err.status === 401) return 'link-refused' // forbidden, a read-only token, a token it doesn't know
  return null
}

// Evani.Link's 409 on a send: that PC's outbox is full (or this PC is out of room for messages).
export const outboxFull = (e: unknown): boolean => (e as { status?: number; code?: string } | null)?.status === 409 && (e as { code?: string }).code === 'conflict'

// A refusal in plain words, for the card and the log. `what`: what was being done.
export function refusalWords(e: unknown, what: 'message' | 'expect' | 'file'): string {
  const err = (e ?? {}) as { status?: number; code?: string }
  switch (err.code) {
    case 'premium_needed':
      return 'Evani.Link needs Evani Plus (Premium) to carry it'
    case 'too_large':
      return what === 'message' ? 'the message is too big for Evani.Link' : 'the files are too big for Evani.Link (over 4 GB)'
    case 'conflict':
      return what === 'message' ? 'too many messages are already waiting for that PC' : what === 'expect' ? 'this PC doesn’t have room for the files' : 'the package changed before it could be sent'
    case 'unknown_peer':
      return 'that PC is no longer linked'
    case 'forbidden':
    case 'read_only_token':
    case 'unauthorized':
      return 'Evani.Link refused the request'
    case 'bad_request':
      return 'Evani.Link didn’t accept the request'
    case 'not_running':
    case 'unavailable':
      return 'Evani.Link isn’t running right now'
    default:
      return 'Evani.Link couldn’t do it right now'
  }
}

export interface SyncLink {
  me(): Promise<{ id: string; name: string } | null>
  peers(): Promise<SyncPeer[]>
  // A message for one paired PC: kept by the agent while that PC is away, delivered in order, the same id once.
  send(to: string, id: string, body: string): Promise<'delivered' | 'queued'>
  receive(after: number, waitMs: number): Promise<{ messages: InMessage[]; next: number }>
  ack(upTo: number): Promise<void>
  // Files: the receiver asks first (expect), then the sender sends; nothing arrives unasked.
  expectFile(id: string, from: string, size: number, sha256: string): Promise<void>
  unexpectFile(id: string): Promise<void>
  sendFile(to: string, id: string, file: string, size: number, sha256: string): Promise<FileState>
  file(id: string): Promise<FileState | null>
  deleteFile(id: string): Promise<void>
  outDir(): string // where a file to send must be put (the agent reads nowhere else)
}

const fileOf = (f: any): FileState | null => {
  if (!f || typeof f !== 'object' || !HEX32.test(String(f.id))) return null
  const state = ['queued', 'sending', 'receiving', 'done', 'failed', 'cancelled'].includes(f.state) ? f.state : 'failed'
  const peer = String(f.peer?.id ?? '').toLowerCase()
  return {
    id: String(f.id),
    direction: f.direction === 'received' ? 'received' : 'sent',
    peer: PC_ID.test(peer) ? peer : '',
    size: Number(f.size) || 0,
    sha256: SHA256.test(String(f.sha256)) ? String(f.sha256) : '',
    state,
    path: f.direction === 'received' && state === 'done' && typeof f.path === 'string' ? f.path : '',
    failed: f.failed ? String(f.failed.code ?? 'failed').slice(0, 60) : ''
  }
}

export function peerOf(p: any): SyncPeer | null {
  const id = String(p?.id ?? '').toLowerCase()
  if (!PC_ID.test(id)) return null
  const kind = String(p?.path?.kind ?? '')
  return {
    id,
    name: pcName(p?.name),
    linked: p?.link === 'ready',
    sameNetwork: kind === 'direct_same_network' || kind === 'direct_this_computer',
    version: String(p?.version ?? '').slice(0, 40),
    mains: p?.resources?.power !== 'battery',
    cpuFreePercent: Number.isFinite(Number(p?.resources?.cpu_free_percent)) ? Math.min(100, Math.max(0, Number(p.resources.cpu_free_percent))) : 50,
    accountProof: p?.link === 'ready' && p?.account_proof === 'verified'
  }
}

// `configDir`: Evani.Link's settings folder (liveLinkCore.ts linkConfigDir).
export function makeSyncLink(client: LinkCall, configDir: string, channel: string = SYNC_CHANNEL): SyncLink {
  const q = `channel=${encodeURIComponent(channel)}`
  return {
    me: async () => {
      const s = await client.call('GET', '/v1/status')
      const id = String(s?.device?.id ?? '').toLowerCase()
      return PC_ID.test(id) ? { id, name: pcName(s?.device?.name) } : null
    },
    peers: async () => {
      const r = await client.call('GET', '/v1/peers')
      return (Array.isArray(r?.peers) ? r.peers : []).map(peerOf).filter((p: SyncPeer | null): p is SyncPeer => !!p)
    },
    send: async (to, id, body) => {
      if (Buffer.byteLength(body) > SYNC_LIMITS.messageBytes) throw { status: 413, code: 'too_large', message: '' }
      const r = await client.call('POST', '/v1/app/messages', { to, channel, id, body })
      return r?.state === 'delivered' ? 'delivered' : 'queued'
    },
    receive: async (after, waitMs) => {
      // Two at a time: a message is up to 262,144 bytes and the checked client reads at most 1 MiB of one answer.
      const r = await client.call('GET', `/v1/app/messages?${q}&after=${Math.max(0, Math.floor(after))}&limit=2&wait_ms=${Math.max(0, Math.min(LINK_LIMITS.waitMs, Math.floor(waitMs)))}`)
      const messages: InMessage[] = []
      for (const m of Array.isArray(r?.messages) ? r.messages : []) {
        const from = String(m?.from?.id ?? '').toLowerCase()
        if (Number.isSafeInteger(m?.seq) && PC_ID.test(from) && typeof m?.body === 'string' && typeof m?.id === 'string') messages.push({ seq: m.seq, from, id: m.id.slice(0, 64), body: m.body })
      }
      // `next` is the only cursor: a number may be missing where a message expired.
      const next = Number.isSafeInteger(r?.next) ? r.next : messages.reduce((n, m) => Math.max(n, m.seq), after)
      return { messages, next: Math.max(after, next) }
    },
    ack: async (upTo) => {
      await client.call('POST', '/v1/app/messages/ack', { channel, up_to: upTo })
    },
    expectFile: async (id, from, size, sha256) => {
      await client.call('PUT', `/v1/app/files/expected/${id}`, { from, channel, size, sha256 })
    },
    unexpectFile: async (id) => {
      await client.call('DELETE', `/v1/app/files/expected/${id}`).catch(() => undefined)
    },
    sendFile: async (to, id, file, size, sha256) => {
      if (!fileNameOk(file)) throw { status: 400, code: 'bad_request', message: '' }
      const f = fileOf(await client.call('POST', '/v1/app/files', { to, channel, id, file, size, sha256 }))
      if (!f) throw { status: 500, code: 'unreadable', message: '' }
      return f
    },
    file: async (id) => {
      try {
        return fileOf(await client.call('GET', `/v1/app/files/${id}`))
      } catch (e) {
        if ((e as { status?: number })?.status === 404) return null
        throw e
      }
    },
    deleteFile: async (id) => {
      await client.call('DELETE', `/v1/app/files/${id}`).catch(() => undefined)
    },
    outDir: () => path.join(configDir, 'app', channel, 'out')
  }
}

// ---- A stand-in for tests: several agents, their links, and the routes above, as the contract has them ----

interface StubAgent {
  id: string
  name: string
  dir: string // its settings folder ('' : files aren't used)
  inbox: { seq: number; from: string; id: string; body: string }[]
  seen: Set<string> // from:id already taken
  seq: number
  expected: Map<string, { from: string; size: number; sha256: string; until: number }>
  files: Map<string, any>
  waiters: (() => void)[]
  version: string
  premium: boolean
  room: boolean // false: no room on its disk for a file that is asked for
  scope: 'full' | 'app' // the token Evani.App holds: 'app' may use only the routes sync needs
  account: string // the account its proofs are for; '' : the preview's stand-in proofs
}

// As a JSON string would hold it: what the agent measures a body by.
const jsonBytes = (s: string): number => Buffer.byteLength(JSON.stringify(s))
const only = (body: any, fields: string[]): boolean => !!body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).every((k) => fields.includes(k))

export function createStubNet(o: { now?: () => number } = {}) {
  const now = o.now ?? (() => Date.now())
  const agents = new Map<string, StubAgent>()
  const down = new Set<string>() // "a|b" (sorted): that link is not ready
  const unpaired = new Set<string>()
  const outbox: { from: string; to: string; id: string; body: string }[] = [] // posted, not yet in the other inbox
  const fileQueue: { from: string; to: string; id: string; file: string; size: number; sha256: string }[] = []
  const hold = { messages: false } // true: nothing is delivered until deliver() is called
  const limits = { outboxMessages: LINK_LIMITS.outboxMessages as number, outboxBytes: LINK_LIMITS.outboxBytes as number, expectations: LINK_LIMITS.expectations as number }
  const key = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`)
  const paired = (a: string, b: string) => agents.has(a) && agents.has(b) && a !== b && !unpaired.has(key(a, b))
  const up = (a: string, b: string) => paired(a, b) && !down.has(key(a, b))
  const fail = (status: number, code: string) => ({ status, code, message: '' })
  const fileFail = (sent: any, code: string) => sent && Object.assign(sent, { state: 'failed', failed: { code, message: '' } })

  // Moves everything whose link is up, in order for each pair. `only`: a filter for tests that lose or delay one.
  function deliver(filter?: (m: { from: string; to: string; body: string }) => boolean): number {
    let moved = 0
    const blocked = new Set<string>() // order is kept: a message that stays blocks the later ones of its pair
    for (let i = 0; i < outbox.length; ) {
      const m = outbox[i]
      const pair = `${m.from}>${m.to}`
      if (!paired(m.from, m.to)) {
        outbox.splice(i, 1)
        continue
      }
      if (blocked.has(pair) || !up(m.from, m.to) || (filter && !filter(m))) {
        blocked.add(pair)
        i++
        continue
      }
      outbox.splice(i, 1)
      const to = agents.get(m.to)!
      if (!to.seen.has(`${m.from}:${m.id}`)) {
        to.seen.add(`${m.from}:${m.id}`)
        to.inbox.push({ seq: ++to.seq, from: m.from, id: m.id, body: m.body })
        for (const w of to.waiters.splice(0)) w()
      }
      moved++
    }
    for (let i = 0; i < fileQueue.length; ) {
      const f = fileQueue[i]
      if (!paired(f.from, f.to)) {
        fileQueue.splice(i, 1)
        continue
      }
      if (!up(f.from, f.to)) {
        i++
        continue
      }
      fileQueue.splice(i, 1)
      const from = agents.get(f.from)!
      const to = agents.get(f.to)!
      const exp = to.expected.get(f.id)
      const sent = from.files.get(f.id)
      // Nothing moves unless the other PC asked for exactly this file, and still does (an expectation lasts a day).
      if (!exp || exp.until <= now() || exp.from !== f.from || exp.size !== f.size || exp.sha256 !== f.sha256) {
        if (exp && exp.until <= now()) to.expected.delete(f.id)
        fileFail(sent, 'not_expected')
        continue
      }
      const src = path.join(from.dir, 'app', SYNC_CHANNEL, 'out', f.file)
      const dest = path.join(to.dir, 'app', SYNC_CHANNEL, 'in', f.from.slice(0, 16), f.id)
      let data: Buffer
      try {
        data = fs.readFileSync(src)
      } catch {
        fileFail(sent, 'source_changed')
        continue
      }
      if (data.length !== f.size || createHash('sha256').update(data).digest('hex') !== f.sha256) {
        fileFail(sent, 'source_changed')
        continue
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.writeFileSync(dest, data)
      to.expected.delete(f.id)
      to.files.set(f.id, { id: f.id, channel: SYNC_CHANNEL, direction: 'received', peer: { id: f.from, name: from.name }, size: f.size, sha256: f.sha256, bytes_done: f.size, state: 'done', path: dest, failed: null })
      if (sent) Object.assign(sent, { state: 'done', bytes_done: f.size })
      moved++
    }
    return moved
  }

  // Everything of a pair goes when it is unpaired, both ways: queued messages, taken ones, expectations and files.
  function forget(a: string, b: string): void {
    for (let i = outbox.length - 1; i >= 0; i--) if (key(outbox[i].from, outbox[i].to) === key(a, b)) outbox.splice(i, 1)
    for (let i = fileQueue.length - 1; i >= 0; i--) if (key(fileQueue[i].from, fileQueue[i].to) === key(a, b)) fileQueue.splice(i, 1)
    for (const [x, y] of [
      [a, b],
      [b, a]
    ]) {
      const ag = agents.get(x)
      if (!ag) continue
      ag.inbox = ag.inbox.filter((m) => m.from !== y)
      for (const k of [...ag.seen]) if (k.startsWith(`${y}:`)) ag.seen.delete(k)
      for (const [id, e] of ag.expected) if (e.from === y) ag.expected.delete(id)
      for (const [id, f] of ag.files) if (f.peer?.id === y) ag.files.delete(id)
    }
  }

  // `account`: the Evani account the stand-in's signed proofs are for (SPEC 2.3). Left out: the preview's stand-in
  // proofs, which prove nothing, so no peer is reported with `account_proof: "verified"`.
  function agent(a0: { id: string; name: string; dir?: string; version?: string; scope?: 'full' | 'app'; account?: string }): LinkCall & { id: string } {
    const a: StubAgent = { id: a0.id, name: a0.name, dir: a0.dir ?? '', inbox: [], seen: new Set(), seq: 0, expected: new Map(), files: new Map(), waiters: [], version: a0.version ?? '0.6.0', premium: true, room: true, scope: a0.scope ?? 'app', account: a0.account ?? '' }
    agents.set(a.id, a)
    const channelOf = (v: unknown): string => {
      if (!channelOk(v)) throw fail(400, 'bad_request')
      return v
    }
    return {
      id: a.id,
      async call(method, route, body: any) {
        const [p, query = ''] = route.split('?')
        const arg = new URLSearchParams(query)
        if (method === 'GET' && p === '/v1/status') return { device: { id: a.id, name: a.name } }
        if (method === 'GET' && p === '/v1/peers')
          return { peers: [...agents.values()].filter((x) => paired(a.id, x.id)).map((x) => ({ id: x.id, name: x.name, link: up(a.id, x.id) ? 'ready' : 'offline', path: { kind: 'direct_same_network' }, version: x.version, resources: { power: 'mains', cpu_free_percent: 80 }, ...(up(a.id, x.id) && a.account && a.account === x.account ? { account_proof: 'verified' } : {}) })) }
        if (!p.startsWith('/v1/app/')) throw a.scope === 'app' && p !== '/v1/events' ? fail(403, 'forbidden') : fail(404, 'not_found')
        if (a.version < '0.6.0') throw fail(404, 'not_found')

        if (method === 'POST' && p === '/v1/app/messages') {
          if (!only(body, ['to', 'channel', 'id', 'body']) || !HEX32.test(String(body.id)) || typeof body.body !== 'string') throw fail(400, 'bad_request')
          channelOf(body.channel)
          if (!paired(a.id, body.to)) throw fail(404, 'unknown_peer')
          if (!a.premium) throw fail(403, 'premium_needed')
          if (Buffer.byteLength(body.body) > LINK_LIMITS.bodyBytes || jsonBytes(body.body) > 2 * LINK_LIMITS.bodyBytes) throw fail(413, 'too_large')
          const mine = outbox.filter((m) => m.from === a.id && m.to === body.to)
          const known = mine.some((m) => m.id === body.id) || agents.get(body.to)!.seen.has(`${a.id}:${body.id}`)
          if (!known) {
            // The outbox for that PC is full: a plain sentence, and nothing is queued.
            if (mine.length >= limits.outboxMessages || mine.reduce((n, m) => n + Buffer.byteLength(m.body), 0) + Buffer.byteLength(body.body) > limits.outboxBytes) throw fail(409, 'conflict')
            outbox.push({ from: a.id, to: body.to, id: body.id, body: body.body })
          }
          if (!hold.messages) deliver()
          const queued = outbox.some((m) => m.from === a.id && m.to === body.to && m.id === body.id)
          return { id: body.id, to: { id: body.to, name: agents.get(body.to)!.name }, state: queued ? 'queued' : 'delivered', text: '' }
        }
        if (method === 'GET' && p === '/v1/app/messages') {
          channelOf(arg.get('channel'))
          const after = Number(arg.get('after') ?? 0)
          const limit = arg.has('limit') ? Number(arg.get('limit')) : 100
          const wait = Math.min(LINK_LIMITS.waitMs, Number(arg.get('wait_ms') ?? 0))
          if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > LINK_LIMITS.answerMessages || !(wait >= 0)) throw fail(400, 'bad_request')
          const waiting = () => a.inbox.filter((m) => m.seq > after)
          if (!waiting().length && wait > 0) await new Promise<void>((r) => (a.waiters.push(r), setTimeout(r, wait).unref?.()))
          const all = waiting()
          // At most `limit` messages and 768 KiB of bodies, and always at least one.
          const list: typeof all = []
          let bytes = 0
          for (const m of all) {
            const size = jsonBytes(m.body)
            if (list.length >= limit || (list.length && bytes + size > LINK_LIMITS.answerBytes)) break
            list.push(m)
            bytes += size
          }
          return {
            messages: list.map((m) => ({ seq: m.seq, from: { id: m.from, name: agents.get(m.from)?.name ?? '' }, channel: SYNC_CHANNEL, id: m.id, body: m.body, sent_unix_ms: now(), received_unix_ms: now() })),
            next: list.length ? list[list.length - 1].seq : after,
            more: list.length < all.length
          }
        }
        if (method === 'POST' && p === '/v1/app/messages/ack') {
          if (!only(body, ['channel', 'up_to']) || !Number.isSafeInteger(body.up_to) || body.up_to < 0) throw fail(400, 'bad_request')
          channelOf(body.channel)
          a.inbox = a.inbox.filter((m) => m.seq > body.up_to) // acknowledged: the agent deletes it
          return { ok: true, text: '' }
        }
        const exp = /^\/v1\/app\/files\/expected\/([0-9a-f]{32})$/.exec(p)
        if (exp && method === 'PUT') {
          if (!only(body, ['from', 'channel', 'size', 'sha256']) || !Number.isSafeInteger(body.size) || body.size < 0 || !SHA256.test(String(body.sha256))) throw fail(400, 'bad_request')
          channelOf(body.channel)
          if (!paired(a.id, body.from)) throw fail(404, 'unknown_peer')
          if (body.size > LINK_LIMITS.fileBytes) throw fail(413, 'too_large')
          for (const [id, e] of a.expected) if (e.until <= now()) a.expected.delete(id)
          const open = [...a.expected.entries()].filter(([id]) => id !== exp[1])
          if (!a.room || open.length >= limits.expectations || open.reduce((n, [, e]) => n + e.size, 0) + body.size > LINK_LIMITS.expectedBytes) throw fail(409, 'conflict')
          const until = now() + LINK_LIMITS.expectationMs
          a.expected.set(exp[1], { from: body.from, size: body.size, sha256: body.sha256, until })
          return { ok: true, expires_unix: Math.floor(until / 1000) }
        }
        if (exp && method === 'DELETE') return a.expected.delete(exp[1]), { ok: true, text: '' }
        if (method === 'POST' && p === '/v1/app/files') {
          if (!only(body, ['to', 'channel', 'id', 'file', 'size', 'sha256']) || !HEX32.test(String(body.id)) || !fileNameOk(body.file) || !Number.isSafeInteger(body.size) || body.size < 0 || !SHA256.test(String(body.sha256))) throw fail(400, 'bad_request')
          channelOf(body.channel)
          if (!paired(a.id, body.to)) throw fail(404, 'unknown_peer')
          if (!a.premium) throw fail(403, 'premium_needed')
          if (body.size > LINK_LIMITS.fileBytes) throw fail(413, 'too_large')
          const had = a.files.get(body.id)
          // The same file again, under way or done: its state. After failed or cancelled it starts again.
          if (had && had.direction === 'sent' && had.state !== 'failed' && had.state !== 'cancelled') return had
          const src = path.join(a.dir, 'app', SYNC_CHANNEL, 'out', body.file)
          let st: fs.Stats
          try {
            st = fs.lstatSync(src)
          } catch {
            throw fail(400, 'bad_request')
          }
          if (!st.isFile()) throw fail(400, 'bad_request') // a link, a junction or a folder
          // Size and SHA-256 are checked before a byte leaves.
          if (st.size !== body.size || createHash('sha256').update(fs.readFileSync(src)).digest('hex') !== body.sha256) throw fail(409, 'conflict')
          a.files.set(body.id, { id: body.id, channel: SYNC_CHANNEL, direction: 'sent', peer: { id: body.to, name: agents.get(body.to)!.name }, size: body.size, sha256: body.sha256, bytes_done: 0, state: up(a.id, body.to) ? 'sending' : 'queued', failed: null })
          fileQueue.push({ from: a.id, to: body.to, id: body.id, file: body.file, size: body.size, sha256: body.sha256 })
          if (!hold.messages) deliver()
          return a.files.get(body.id)
        }
        if (method === 'GET' && p === '/v1/app/files') {
          if (arg.has('channel')) channelOf(arg.get('channel'))
          return { files: [...a.files.values()].reverse() }
        }
        const one = /^\/v1\/app\/files\/([0-9a-f]{32})$/.exec(p)
        if (one && method === 'GET') {
          if (!a.files.has(one[1])) throw fail(404, 'not_found')
          return a.files.get(one[1])
        }
        if (one && method === 'DELETE') {
          const f = a.files.get(one[1])
          if (!f) throw fail(404, 'not_found')
          if (f.direction === 'received' && f.path) fs.rmSync(f.path, { force: true })
          for (let i = fileQueue.length - 1; i >= 0; i--) if (fileQueue[i].from === a.id && fileQueue[i].id === one[1]) fileQueue.splice(i, 1)
          a.files.delete(one[1])
          return { ok: true, text: '' }
        }
        throw fail(404, 'not_found')
      }
    }
  }

  return {
    agent,
    deliver,
    hold,
    outbox,
    limits,
    // A link goes down or comes back (both directions): messages wait in the sender's outbox meanwhile.
    link: (a: string, b: string, isUp: boolean) => {
      if (isUp) down.delete(key(a, b))
      else down.add(key(a, b))
      if (isUp && !hold.messages) deliver()
    },
    unpair: (a: string, b: string) => {
      unpaired.add(key(a, b))
      forget(a, b)
    },
    // Evani Plus (Premium) on a PC, and room on its disk for files it is asked to take.
    premium: (id: string, on: boolean) => void (agents.get(id) && (agents.get(id)!.premium = on)),
    room: (id: string, on: boolean) => void (agents.get(id) && (agents.get(id)!.room = on)),
    inbox: (id: string) => agents.get(id)?.inbox ?? [],
    expected: (id: string) => [...(agents.get(id)?.expected.keys() ?? [])]
  }
}

export type StubNet = ReturnType<typeof createStubNet>
