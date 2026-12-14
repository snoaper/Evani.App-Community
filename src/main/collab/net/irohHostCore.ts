// Evani.Collaborate's internet connection: one iroh endpoint (n0-computer's iroh, through its official
// Node binding @number0/iroh, MIT OR Apache-2.0), run inside a helper process of its own
// (collabNetProcess.ts), never in Evani.App's main process. Why a process of its own: the binding is
// native code; if it fails to load, panics or stalls, only this helper stops and the Collaborate tab
// says so, while the rest of Evani.App carries on. The same reason the speech engine has its own
// process (ttsProcess.ts).
//
// What it does, nothing more: bind one endpoint with the key it is given (derived from this install's
// Collaborate key, never the key itself: core/identity.ts irohSecret), dial peers by their endpoint id
// (direct path first, then the relay), accept peers that dial in, and carry text frames on one QUIC
// stream per link (4-byte length, then UTF-8). QUIC/TLS seals every byte between the two endpoint keys,
// so a relay carrying the traffic sees only sealed packets; the sealed session above it (share/session.ts)
// seals every frame again between the two people's own keys. No discovery service is used (no n0 DNS,
// no pkarr): addresses come from invites and Evani's relay only.
//
// Electron-free and given the binding as a value, so tests drive it the same way the process does.
// Messages: ToNet in, FromNet out (both plain, structured-clone safe). tests/collabIroh.test.mjs.

export const COLLAB_ALPN = 'evani/collab/1'
export const MAX_NET_FRAME = 80 * 1024 * 1024
const CHUNK = 256 * 1024 // the binding passes bytes as plain arrays: moderate pieces keep each call short
const MAX_CONNS = 64
const DIAL_MS = 20_000

export type NetPath = 'direct' | 'relay' | 'unknown'

export interface NetAddr {
  node: string // the endpoint id (hex)
  relay: string | null
  direct: string[]
}

export type ToNet =
  | { t: 'start'; secret: number[]; relays: string[]; bind?: string[]; relayOnly?: boolean }
  | { t: 'dial'; c: number; addr: NetAddr }
  | { t: 'send'; c: number; text: string }
  | { t: 'close'; c: number }
  | { t: 'stop' }

export type FromNet =
  | { t: 'ready' }
  | { t: 'load-failed'; why: string }
  | { t: 'started'; addr: NetAddr }
  | { t: 'start-failed'; why: string }
  | { t: 'addr'; addr: NetAddr }
  | { t: 'relay'; connected: boolean; urls: string[] }
  | { t: 'open'; c: number; remote: string; path: NetPath }
  | { t: 'incoming'; c: number; remote: string; path: NetPath }
  | { t: 'data'; c: number; text: string }
  | { t: 'path'; c: number; path: NetPath }
  | { t: 'closed'; c: number; why: string }
  | { t: 'stopped' }

// The parts of @number0/iroh used here (its own index.d.ts has the full surface).
export interface IrohBinding {
  Endpoint: { builder(): any }
  EndpointAddr: new (id: any, relayUrl?: string | null, addresses?: string[] | null) => any
  EndpointId: { fromString(s: string): any }
  RelayMode: { disabled(): any; customFromUrls(urls: string[]): any }
  presetMinimal(builder: any): void
}

const HEX64 = /^[0-9a-f]{64}$/
const ADDR_RE = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-fA-F:.%a-zA-Z]+\]):\d{1,5}$/
export const isNetAddr = (v: unknown): v is NetAddr => {
  const a = v as NetAddr
  return (
    !!a &&
    typeof a === 'object' &&
    typeof a.node === 'string' &&
    HEX64.test(a.node) &&
    (a.relay === null || (typeof a.relay === 'string' && /^https?:\/\/[A-Za-z0-9.:[\]-]+(\/[A-Za-z0-9._~/-]*)?$/.test(a.relay) && a.relay.length <= 200)) &&
    Array.isArray(a.direct) &&
    a.direct.length <= 16 &&
    a.direct.every((d) => typeof d === 'string' && d.length <= 64 && ADDR_RE.test(d))
  )
}

const err = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 300)

// The binding calls watchers Node-style, (error, value); some builds pass the value alone. Either way
// the watcher gets the value, and a watcher that throws never takes the helper down.
function news<T>(fn: (v: T) => void): (...args: unknown[]) => void {
  return (...args) => {
    try {
      if (args.length >= 2 && args[0]) return // an error from the watcher: nothing to report
      fn((args.length >= 2 ? args[1] : args[0]) as T)
    } catch {
      /* ignored */
    }
  }
}

interface Conn {
  conn: any
  send: any
  recv: any
  writing: Promise<void>
  closed: boolean
  watch: any
}

export function createIrohHost(o: { iroh: IrohBinding; post: (m: FromNet) => void }) {
  const { iroh } = o
  const alpn = [...Buffer.from(COLLAB_ALPN)]
  let ep: any = null
  let stopping = false
  let nextIn = -1 // incoming links get negative ids, dialled ones the caller's positive ids
  const conns = new Map<number, Conn>()
  const watches: any[] = []
  const post = (m: FromNet) => {
    try {
      o.post(m)
    } catch {
      /* the parent is gone */
    }
  }

  const addrOf = (a: any): NetAddr => ({ node: String(a.id().toString()), relay: a.relayUrl() ?? null, direct: (a.directAddresses() as string[]).slice(0, 16) })

  function pathOf(conn: any): NetPath {
    try {
      const paths = conn.paths() as { isSelected: boolean; isIp: boolean; isRelay: boolean }[]
      const sel = paths.find((p) => p.isSelected) ?? paths[0]
      return !sel ? 'unknown' : sel.isIp ? 'direct' : sel.isRelay ? 'relay' : 'unknown'
    } catch {
      return 'unknown'
    }
  }

  function close(c: number, why: string, tell = true): void {
    const k = conns.get(c)
    if (!k || k.closed) return
    k.closed = true
    conns.delete(c)
    try {
      void k.watch?.stop?.()
    } catch {
      /* gone */
    }
    try {
      k.conn.close(0n, [...Buffer.from(why.slice(0, 60))])
    } catch {
      /* gone */
    }
    if (tell) post({ t: 'closed', c, why })
  }

  // One frame at a time: 4-byte length, then the text. A frame over the cap ends the link.
  async function readLoop(c: number, k: Conn): Promise<void> {
    let buf = Buffer.alloc(0)
    try {
      for (;;) {
        const piece = (await k.recv.read(CHUNK)) as number[]
        if (k.closed) return
        if (!piece.length) return close(c, 'ended')
        buf = buf.length ? Buffer.concat([buf, Buffer.from(piece)]) : Buffer.from(piece)
        while (buf.length >= 4) {
          const len = buf.readUInt32BE(0)
          if (len > MAX_NET_FRAME) return close(c, 'frame too big')
          if (buf.length < 4 + len) break
          const text = buf.subarray(4, 4 + len).toString('utf8')
          buf = buf.subarray(4 + len)
          if (len) post({ t: 'data', c, text }) // an empty frame only opens the stream
        }
      }
    } catch (e) {
      close(c, `link lost: ${err(e)}`)
    }
  }

  function adopt(c: number, conn: any, bi: any, kind: 'open' | 'incoming'): void {
    if (stopping) {
      try {
        conn.close(0n, [])
      } catch {
        /* gone */
      }
      return
    }
    const k: Conn = { conn, send: bi.send, recv: bi.recv, writing: Promise.resolve(), closed: false, watch: null }
    conns.set(c, k)
    let last: NetPath = pathOf(conn)
    try {
      k.watch = conn.watchPaths(
        news(() => {
          const p = pathOf(conn)
          if (p !== last && !k.closed) {
            last = p
            post({ t: 'path', c, path: p })
          }
        })
      )
    } catch {
      /* no path news: the tab shows "connected" only */
    }
    post({ t: kind, c, remote: String(conn.remoteId().toString()), path: last })
    void readLoop(c, k)
    void conn
      .closed()
      .then((why: string) => close(c, `closed: ${String(why).slice(0, 120)}`))
      .catch(() => close(c, 'closed'))
  }

  async function acceptLoop(): Promise<void> {
    while (ep && !stopping) {
      let inc: any
      try {
        inc = await ep.acceptNext()
      } catch {
        return
      }
      if (!inc) return
      void (async () => {
        try {
          if (conns.size >= MAX_CONNS) return void (await inc.refuse())
          const conn = await (await inc.accept()).connect()
          const bi = await Promise.race([conn.acceptBi(), new Promise((_, rej) => setTimeout(() => rej(new Error('no stream')), DIAL_MS))])
          adopt(nextIn--, conn, bi, 'incoming')
        } catch {
          /* a failed handshake: nothing to tell */
        }
      })()
    }
  }

  async function start(m: Extract<ToNet, { t: 'start' }>): Promise<void> {
    if (ep) return post({ t: 'start-failed', why: 'already started' })
    try {
      if (!Array.isArray(m.secret) || m.secret.length !== 32) throw new Error('bad key')
      const b = iroh.Endpoint.builder()
      iroh.presetMinimal(b) // crypto only: no n0 relays, no n0 discovery
      b.secretKey(m.secret)
      b.alpns([alpn])
      const relays = (m.relays ?? []).filter((u) => typeof u === 'string' && /^https?:\/\//.test(u)).slice(0, 4)
      b.relayMode(relays.length ? iroh.RelayMode.customFromUrls(relays) : iroh.RelayMode.disabled())
      for (const a of m.bind ?? []) b.bindAddr(a)
      if (m.relayOnly) {
        // Only through the relay (as behind a firewall that blocks direct UDP). The published binding
        // has no such switch; the relay-fallback test uses a build of its source that does.
        if (typeof b.clearIpTransports !== 'function') throw new Error('this iroh build can’t go relay-only')
        b.clearIpTransports()
      }
      ep = await b.bind()
      post({ t: 'started', addr: addrOf(ep.addr()) })
      try {
        watches.push(
          ep.watchAddr(
            news((a: any) => {
              if (a) post({ t: 'addr', addr: addrOf(a) })
            })
          )
        )
        watches.push(
          ep.watchHomeRelay(
            news((urls: string[] | null) => {
              const list = Array.isArray(urls) ? urls.filter((u) => typeof u === 'string') : []
              post({ t: 'relay', connected: list.length > 0, urls: list.slice(0, 4) })
            })
          )
        )
      } catch {
        /* no address news */
      }
      void acceptLoop()
    } catch (e) {
      ep = null
      post({ t: 'start-failed', why: err(e) })
    }
  }

  async function dial(m: Extract<ToNet, { t: 'dial' }>): Promise<void> {
    if (!ep) return post({ t: 'closed', c: m.c, why: 'not started' })
    if (!isNetAddr(m.addr) || !Number.isInteger(m.c) || m.c <= 0) return post({ t: 'closed', c: m.c, why: 'bad address' })
    if (conns.size >= MAX_CONNS) return post({ t: 'closed', c: m.c, why: 'too many links' })
    try {
      const id = iroh.EndpointId.fromString(m.addr.node)
      const addr = new iroh.EndpointAddr(id, m.addr.relay, m.addr.direct)
      const conn = await Promise.race([ep.connect(addr, alpn), new Promise((_, rej) => setTimeout(() => rej(new Error('no answer in time')), DIAL_MS))])
      const bi = await (conn as any).openBi()
      // QUIC opens a stream only once something is sent on it: a zero-length frame wakes the other side.
      await bi.send.writeAll([0, 0, 0, 0])
      adopt(m.c, conn, bi, 'open')
    } catch (e) {
      post({ t: 'closed', c: m.c, why: `could not connect: ${err(e)}` })
    }
  }

  function send(m: Extract<ToNet, { t: 'send' }>): void {
    const k = conns.get(m.c)
    if (!k || k.closed || typeof m.text !== 'string') return
    const body = Buffer.from(m.text, 'utf8')
    if (body.length > MAX_NET_FRAME) return close(m.c, 'frame too big')
    const head = Buffer.alloc(4)
    head.writeUInt32BE(body.length, 0)
    const frame = Buffer.concat([head, body])
    k.writing = k.writing.then(async () => {
      if (k.closed) return
      try {
        for (let i = 0; i < frame.length; i += CHUNK) await k.send.writeAll(Array.from(frame.subarray(i, i + CHUNK)))
      } catch (e) {
        close(m.c, `send failed: ${err(e)}`)
      }
    })
  }

  async function stop(): Promise<void> {
    stopping = true
    for (const c of [...conns.keys()]) close(c, 'stopped', false)
    for (const w of watches.splice(0)) {
      try {
        await w?.stop?.()
      } catch {
        /* gone */
      }
    }
    const e = ep
    ep = null
    if (e) await e.close().catch(() => {})
    post({ t: 'stopped' })
  }

  return {
    handle(m: ToNet): void | Promise<void> {
      if (!m || typeof m !== 'object') return
      switch (m.t) {
        case 'start':
          return start(m)
        case 'dial':
          return dial(m)
        case 'send':
          return send(m)
        case 'close':
          return close(m.c, 'closed here', false)
        case 'stop':
          return stop()
      }
    },
    links: () => conns.size
  }
}
