// Evani.Collaborate over the internet (stage 2): the transport interface (transport.ts) on top of an
// iroh endpoint that runs in a helper process of its own (net/collabNetProcess.ts). This side never
// loads native code: it only sends and receives plain messages over the helper's channel, so if the
// helper can't start, crashes or stalls, this transport reports it (status) and the rest of Evani.App
// is untouched. A helper that stops unexpectedly is started again after a pause; links that were open
// end, and the workspace code reconnects as it does after any drop.
//
// Finding each other goes through Evani's relay's "peer" role (rendezvous.ts): invite boxes sealed with
// a key from the code, and key-signed address records. Reaching each other is iroh's job: direct path
// first (hole punching), the relay as the fallback, every packet sealed between the two endpoints.
// tests/collabIroh.test.mjs (two and three copies on this PC, a local relay, a relay-only copy).

import { sealBox, openBox } from '../core/invite'
import { signWithSeed } from '../core/identity'
import type { FromNet, NetAddr, NetPath, ToNet } from '../net/irohHostCore'
import { announceText, type Rendezvous } from './rendezvous'
import { guarded } from './guarded'
import { isPeerAddress, type CollabConnection, type CollabTransport, type InviteOffer, type KeySigner, type LinkPath, type PeerAddress, type TransportStatus } from './transport'

// The helper process, as this side sees it (collab.ts makes one from an Electron utility process;
// tests from a plain child process).
export interface NetChannel {
  post(m: ToNet): void
  onMessage(cb: (m: FromNet) => void): void
  onExit(cb: (why: string) => void): void
  kill(): void
}

export interface IrohTransportOptions {
  open: () => NetChannel
  secret: Uint8Array // 32 bytes: core/identity.ts irohSecret
  relayUrl: string | null // Evani's iroh relay; null: direct paths only
  rendezvous: Rendezvous | null // Evani's relay's peer role; null: no invites or lookups over the internet
  bind?: string[] // tests: ['127.0.0.1:0', '[::1]:0'] (loopback only)
  relayOnly?: boolean // tests: as behind a firewall that blocks direct UDP
  startMs?: number
  restartMs?: number
  now?: () => number
}

const START_MS = 20_000

export function createIrohTransport(o: IrohTransportOptions): CollabTransport {
  const now = o.now ?? Date.now
  let ch: NetChannel | null = null
  let st: TransportStatus = { kind: 'iroh', state: 'starting', relay: o.relayUrl ? 'unreachable' : 'off' }
  let addr: NetAddr | null = null
  let stopping = false
  let incoming: ((c: CollabConnection) => void) | null = null
  let restartTimer: NodeJS.Timeout | null = null
  let lastAnnounce: { signer: KeySigner } | null = null
  let announceTimer: NodeJS.Timeout | null = null
  let next = 1
  const waiters = new Map<number, { resolve: (c: CollabConnection) => void; reject: (e: Error) => void }>()
  const links = new Map<number, ReturnType<typeof link>>()
  const statusCbs: ((s: TransportStatus) => void)[] = []
  let startWait: { resolve: (a: NetAddr) => void; reject: (e: Error) => void } | null = null

  const setStatus = (s: Partial<TransportStatus>) => {
    st = { ...st, ...s }
    if (s.state === 'ready' || s.state === 'starting') delete st.why
    if (s.why) st.why = s.why
    for (const cb of statusCbs) {
      try {
        cb(st)
      } catch {
        /* a view that failed never stops the link */
      }
    }
  }

  function link(c: number, path: NetPath) {
    let onMsg: ((t: string) => void) | null = null
    const queue: string[] = []
    const closers: (() => void)[] = []
    const pathCbs: ((p: LinkPath) => void)[] = []
    let current: LinkPath = path
    let closed = false
    const conn: CollabConnection & { deliver(t: string): void; ended(): void; moved(p: NetPath): void } = {
      send(text) {
        if (!closed) ch?.post({ t: 'send', c, text })
      },
      onMessage(cb) {
        onMsg = cb
        while (queue.length) {
          const t = queue.shift()!
          guarded('link message', () => cb(t))
        }
      },
      onClose(cb) {
        if (closed) guarded('link ended', cb)
        else closers.push(cb)
      },
      close() {
        if (closed) return
        ch?.post({ t: 'close', c })
        conn.ended()
      },
      path: () => current,
      onPath(cb) {
        pathCbs.push(cb)
      },
      deliver(text) {
        if (closed) return
        if (onMsg) guarded('link message', () => onMsg!(text))
        else queue.push(text)
      },
      // Each closer runs on its own: one that fails (a save refused, guarded.ts) never skips the rest or escapes.
      ended() {
        if (closed) return
        closed = true
        links.delete(c)
        for (const cb of closers.splice(0)) guarded('link ended', cb)
      },
      moved(p) {
        current = p
        for (const cb of pathCbs) guarded('link path', () => cb(p))
      }
    }
    links.set(c, conn)
    return conn
  }

  function onNet(m: FromNet): void {
    if (!m || typeof m !== 'object') return
    switch (m.t) {
      case 'load-failed':
        setStatus({ state: 'failed', why: `The internet connection couldn’t load on this PC (${m.why}).` })
        startWait?.reject(new Error(st.why))
        startWait = null
        return
      case 'started':
        addr = m.addr
        startWait?.resolve(m.addr)
        startWait = null
        return
      case 'start-failed':
        setStatus({ state: 'failed', why: `The internet connection couldn’t start (${m.why}).` })
        startWait?.reject(new Error(st.why))
        startWait = null
        return
      case 'addr':
        addr = m.addr
        scheduleAnnounce()
        return
      case 'relay':
        if (o.relayUrl) setStatus({ relay: m.connected ? 'connected' : 'unreachable' })
        return
      case 'open': {
        const w = waiters.get(m.c)
        if (!w) return void ch?.post({ t: 'close', c: m.c })
        waiters.delete(m.c)
        w.resolve(link(m.c, m.path))
        return
      }
      case 'incoming': {
        const conn = link(m.c, m.path)
        if (incoming) guarded('incoming link', () => incoming!(conn))
        else conn.close()
        return
      }
      case 'data':
        links.get(m.c)?.deliver(m.text)
        return
      case 'path':
        links.get(m.c)?.moved(m.path)
        return
      case 'closed': {
        const w = waiters.get(m.c)
        if (w) {
          waiters.delete(m.c)
          w.reject(new Error(friendly(m.why)))
        }
        links.get(m.c)?.ended()
        return
      }
    }
  }

  const friendly = (why: string) =>
    /no answer in time|timed? ?out/i.test(why) ? 'The other Evani.App didn’t answer (it may be offline, or both networks block the way and the relay can’t be reached).' : `The other Evani.App could not be reached (${why.slice(0, 160)}).`

  function boot(): Promise<NetAddr> {
    ch = o.open()
    const mine = ch
    return new Promise<NetAddr>((resolve, reject) => {
      const timer = setTimeout(() => {
        startWait = null
        setStatus({ state: 'failed', why: 'The internet connection didn’t start in time.' })
        reject(new Error(st.why))
      }, o.startMs ?? START_MS)
      startWait = {
        resolve: (a) => {
          clearTimeout(timer)
          setStatus({ state: 'ready' })
          resolve(a)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        }
      }
      mine.onMessage((m) => {
        if (ch !== mine) return
        if (m?.t === 'ready') mine.post({ t: 'start', secret: [...o.secret], relays: o.relayUrl ? [o.relayUrl] : [], ...(o.bind ? { bind: o.bind } : {}), ...(o.relayOnly ? { relayOnly: true } : {}) })
        else guarded(`network message “${String(m?.t ?? '?').slice(0, 20)}”`, () => onNet(m))
      })
      mine.onExit((why) => {
        if (ch !== mine) return
        ch = null
        for (const l of [...links.values()]) guarded('link ended', () => l.ended())
        for (const [c, w] of waiters) {
          waiters.delete(c)
          w.reject(new Error('The internet connection stopped.'))
        }
        if (startWait) {
          startWait.reject(new Error(`The internet connection stopped while starting (${why}).`))
          startWait = null
        }
        if (stopping) return
        const failedToLoad = st.state === 'failed' && /couldn’t load/.test(st.why ?? '')
        setStatus({ state: 'failed', why: failedToLoad ? st.why : `The internet connection stopped (${why}); trying again.` })
        if (!failedToLoad) scheduleRestart()
      })
    })
  }

  function scheduleRestart(): void {
    if (restartTimer || stopping) return
    restartTimer = setTimeout(() => {
      restartTimer = null
      if (stopping) return
      setStatus({ state: 'starting' })
      boot()
        .then(() => (lastAnnounce ? announceNow() : undefined))
        .catch(() => scheduleRestart())
    }, o.restartMs ?? 5000)
    restartTimer.unref?.()
  }

  function scheduleAnnounce(): void {
    if (!lastAnnounce || announceTimer) return
    announceTimer = setTimeout(() => {
      announceTimer = null
      void announceNow()
    }, 1500)
    announceTimer.unref?.()
  }

  async function announceNow(): Promise<void> {
    if (!lastAnnounce || !addr || !o.rendezvous) return
    const ts = now()
    const { signer } = lastAnnounce
    const a = { node: addr.node, relay: addr.relay ?? o.relayUrl, direct: addr.direct.slice(0, 16) }
    const text = announceText(signer.key, a, ts)
    try {
      await o.rendezvous.announce({ v: 2, key: signer.key, addr: a, ts, sig: signer.sign(text), nsig: signWithSeed(text, o.secret) })
    } catch {
      /* the relay is unreachable: peers that have the address from an invite still reach us */
    }
  }

  const transport: CollabTransport = {
    kind: 'iroh',
    status: () => ({ ...st }),
    onStatus(cb) {
      statusCbs.push(cb)
    },
    async start(onIncoming) {
      if (ch) throw new Error('already started')
      incoming = onIncoming
      stopping = false
      setStatus({ state: 'starting' })
      const a = await boot()
      return { transport: 'iroh', node: a.node, relay: a.relay ?? o.relayUrl, direct: a.direct }
    },
    dial(address: PeerAddress) {
      if (!isPeerAddress(address) || address.transport !== 'iroh') return Promise.reject(new Error('That address isn’t an internet one.'))
      if (!ch || st.state !== 'ready') return Promise.reject(new Error(st.why ?? 'The internet connection isn’t ready yet.'))
      const c = next++
      return new Promise((resolve, reject) => {
        waiters.set(c, { resolve, reject })
        ch!.post({ t: 'dial', c, addr: { node: address.node, relay: address.relay ?? o.relayUrl, direct: address.direct } })
      })
    },
    async publishInvite(inviteId, offer, boxKey) {
      if (!o.rendezvous) throw new Error('Invites over the internet need Evani’s relay, which isn’t set up here.')
      await o.rendezvous.putInvite(inviteId, sealBox(offer, boxKey), offer.expiresAt)
    },
    async findInvite(inviteId, boxKey) {
      if (!o.rendezvous) return null
      const rec = await o.rendezvous.getInvite(inviteId)
      if (!rec || rec.exp < now()) return null
      const v = openBox(rec.box, boxKey) as InviteOffer | null
      if (!v || v.v !== 1 || typeof v.host !== 'string' || !isPeerAddress(v.address) || typeof v.expiresAt !== 'number' || v.expiresAt < now()) return null
      return v
    },
    async withdrawInvite(inviteId) {
      await o.rendezvous?.dropInvite(inviteId).catch(() => {})
    },
    async announce(_address, signer) {
      lastAnnounce = { signer }
      await announceNow()
    },
    // Where the person's endpoint is now (its relay and direct addresses may have changed): only a
    // record signed by that endpoint and by that person counts.
    async locate(key, last) {
      if (!o.rendezvous || !last || last.transport !== 'iroh') return null
      try {
        const rec = await o.rendezvous.locate(last.node)
        return rec && rec.key === key ? { transport: 'iroh', ...rec.addr } : null
      } catch {
        return null
      }
    },
    async stop() {
      stopping = true
      if (restartTimer) clearTimeout(restartTimer)
      if (announceTimer) clearTimeout(announceTimer)
      restartTimer = announceTimer = null
      const c = ch
      for (const l of [...links.values()]) l.ended()
      if (c) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 2000)
          c.onMessage((m) => {
            if (m?.t === 'stopped') {
              clearTimeout(t)
              resolve()
            }
          })
          c.post({ t: 'stop' })
        })
        c.kill()
      }
      ch = null
      setStatus({ state: 'stopped' })
    }
  }
  return transport
}
