// Evani Remote's client for both the phone page and the desktop smoke probe.
// The host supplies storage and a socket. Pairing, the sealed session with
// src/main/remoteHubCore.ts, calls and live events stay independent of the UI.
//
// What the phone keeps (localStorage on the page): its own long-term key pair
// and the desktop's public key. Nothing else: every view is fetched live, and
// the session key lives only in memory for one connection.

import {
  REMOTE_PROTOCOL,
  checkCode,
  createSession,
  fromB64,
  isScope,
  keyPairFromSecret,
  newKeyPair,
  openFrom,
  parseWire,
  publicKeyOf,
  sealTo,
  sessionKey,
  toB64,
  type KeyPair,
  type PairOffer,
  type RemoteScope,
  type Session
} from './remoteProtocol'

// ---- What it needs from the page ----

// A WebSocket, or a stand-in for one in tests.
export interface SocketLike {
  send(text: string): void
  close(): void
  onopen: (() => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: (() => void) | null
  onerror: (() => void) | null
}

export interface ClientStore {
  get(): string | null
  set(value: string | null): void
}

export interface ClientDeps {
  connect: () => SocketLike
  store: ClientStore
  offer: PairOffer | null // from the QR code's #pair=, already decoded
  deviceName: string // suggested to the desktop; you can change it there
  // Which way the phone is reaching its PC (remoteApi.ts): named in "can't reach" so the words fit the way in
  // use. Left out: the plain words alone.
  route?: () => RemoteRoute | null
  now?: () => number
  timer?: (fn: () => void, ms: number) => () => void
}

// The phone's saved pairing.
export interface StoredDevice {
  v: 1
  desktopPk: string
  pk: string
  sk: string
  id: string
  name: string
  scope: RemoteScope
}

export type ClientStatus =
  | { kind: 'unpaired' } // nothing saved and no code: scan the QR code in Evani.App
  | { kind: 'connecting' }
  | { kind: 'waiting'; code: string } // asked to pair: approve it in Evani.App (the same number shows there)
  | { kind: 'ready'; id: string; name: string; scope: RemoteScope }
  | { kind: 'offline'; why: string; pcOff?: boolean; route?: RemoteRoute } // trying again by itself (pcOff: the PC can't be reached at all)
  | { kind: 'refused'; why: string } // needs a new QR code

// The ways to the PC (docs/remote.md): Evani's relay, or straight over the home network.
export type RemoteRoute = 'relay' | 'lan'

export const ROUTE_WORDS: Record<RemoteRoute, string> = {
  relay: 'through Evani’s relay',
  lan: 'on your home network'
}

export const CALL_TIMEOUT_MS = 60_000
export const READY_WAIT_MS = 15_000
export const PING_MS = 25_000
// No answer to a ping in this long: the connection is dead (a phone that changed network keeps a
// socket that never closes by itself), so it is dropped and dialled again.
export const PONG_WAIT_MS = 15_000
// Not connected this long after it started trying: say plainly that the PC can't be reached (with Try again).
export const REACH_MS = 10_000
// The PC's welcome must come this long after the hello, or the connection is dropped and dialled again
// (something answered that isn't the PC, or the link died mid-handshake).
export const HELLO_WAIT_MS = 10_000
// Calls this phone keeps waiting on the desktop at once; the rest wait their turn here. The desktop refuses a
// phone's 17th waiting call ("Too many requests at once", remoteHubCore.ts MAX_IN_FLIGHT = 16), and the phone's
// start (or a reconnection after Restart & update) asks for every project's threads, its chat and more together.
export const MAX_CALLS_IN_FLIGHT = 8
const RETRY_MS = [1000, 2000, 4000, 8000, 15000]

const WHY: Record<string, string> = {
  expired: 'That code ran out. Scan the new code in Evani.App (Settings › Evani Remote) on your PC.',
  locked: 'That code was locked after too many tries. Make a new one in Evani.App (Settings › Evani Remote) and scan it.',
  refused: 'Evani.App didn’t take that code. Scan the code in Evani.App (Settings › Evani Remote) again.',
  revoked: 'This phone was disconnected in Evani.App. To use it again, scan the code in Settings › Evani Remote on your PC.',
  'unknown-device': 'Evani.App doesn’t know this phone any more. Pair it again: scan the code in Settings › Evani Remote on your PC.',
  version: 'This page is out of date. Reload it.',
  interrupted: 'Pairing was interrupted. Scan the code in Evani.App (Settings › Evani Remote) again.',
  busy: 'Evani.App has too many connections right now. Trying again…',
  off: 'Evani Remote was turned off on the PC. Waiting for it to come back…',
  'pc-offline': 'Your computer is off or Evani is closed.',
  lost: 'Lost the connection to Evani.App. Trying again…'
}
export const PC_OFFLINE = WHY['pc-offline']

// "Can't reach your PC", in words for the way in use: the relay and the home network say the PC is off or Evani
// is closed (the phone's own side is fine). Unknown: the plain words.
export function pcOfflineWhy(route: RemoteRoute | null | undefined): string {
  if (route === 'relay' || route === 'lan') return `Can’t reach your PC ${ROUTE_WORDS[route]}. ${PC_OFFLINE}`
  return PC_OFFLINE
}

export function readStored(text: string | null): StoredDevice | null {
  if (!text) return null
  try {
    const d = JSON.parse(text) as Partial<StoredDevice>
    if (d?.v !== 1 || !publicKeyOf(d.desktopPk) || !publicKeyOf(d.pk) || typeof d.id !== 'string' || typeof d.name !== 'string' || !isScope(d.scope)) return null
    const sk = fromB64(d.sk, 64)
    if (!sk || sk.length !== 32 || toB64(keyPairFromSecret(sk).publicKey) !== d.pk) return null
    return d as StoredDevice
  } catch {
    return null
  }
}

export function createRemoteClient(deps: ClientDeps) {
  const now = deps.now ?? Date.now
  const timer =
    deps.timer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms)
      return () => clearTimeout(t)
    })

  let stored = readStored(deps.store.get())
  let offer = deps.offer
  let status: ClientStatus = { kind: 'connecting' }
  let socket: SocketLike | null = null
  let stage: 'pair' | 'paired' | 'hello' | 'session' | null = null
  let pairKeys: KeyPair | null = null // this pairing's new key pair (kept once approved)
  let ephemeral: KeyPair | null = null
  let session: Session | null = null
  let stopped = false
  let generation = 0 // stop, forget and terminal refusal invalidate calls still waiting for a slot
  let retries = 0
  let cancelRetry: (() => void) | null = null
  let cancelPing: (() => void) | null = null
  let cancelPong: (() => void) | null = null
  let cancelReach: (() => void) | null = null
  let cancelHello: (() => void) | null = null
  let nextId = 1
  const calls = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; cancel: () => void }>()
  // Places for calls on the desktop (MAX_CALLS_IN_FLIGHT); queued calls take a freed one in order.
  let outstanding = 0
  let unanswered = 0 // calls asked for and not yet settled (waiting for the connection, a place or the answer)
  const queued: (() => void)[] = []
  const takePlace = (): Promise<void> => {
    if (outstanding < MAX_CALLS_IN_FLIGHT) {
      outstanding++
      return Promise.resolve()
    }
    return new Promise((resolve) => queued.push(resolve))
  }
  const freePlace = (): void => {
    const next = queued.shift()
    if (next) next() // the place passes straight on
    else outstanding--
  }
  const readyWaiters = new Set<(why?: string) => void>()
  const statusListeners = new Set<(s: ClientStatus) => void>()
  const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>()

  function setStatus(s: ClientStatus): void {
    status = s
    if (s.kind === 'refused' || s.kind === 'unpaired') {
      generation++
      const why = s.kind === 'refused' ? s.why : 'Not connected to Evani.App.'
      for (const done of readyWaiters) done(why)
    }
    // The time limit for reaching the PC runs while it is trying (connecting, or offline and retrying).
    if (s.kind === 'connecting' || (s.kind === 'offline' && !s.pcOff)) {
      if (!cancelReach && !stopped) cancelReach = timer(onReachTimeout, REACH_MS)
    } else {
      cancelReach?.()
      cancelReach = null
    }
    for (const l of [...statusListeners]) l(s)
    if (s.kind === 'ready') {
      for (const w of [...readyWaiters]) w()
      emit('remote:ready', [])
    }
  }

  // Still not through after REACH_MS: the PC (or the way to it) is down. Say so plainly; it keeps trying.
  function onReachTimeout(): void {
    cancelReach = null
    if (stopped) return
    if (status.kind === 'connecting' || (status.kind === 'offline' && status.why === WHY.lost)) setStatus(pcOffStatus())
  }

  // The PC can't be reached: the words name the way in use, when the page says which (deps.route).
  function pcOffStatus(): ClientStatus {
    if (!deps.route) return { kind: 'offline', why: WHY['pc-offline'], pcOff: true }
    let route: RemoteRoute | null = null
    try {
      route = deps.route()
    } catch {
      /* unknown: the plain words */
    }
    return route ? { kind: 'offline', why: pcOfflineWhy(route), pcOff: true, route } : { kind: 'offline', why: WHY['pc-offline'], pcOff: true }
  }

  function emit(channel: string, args: unknown[]): void {
    for (const l of [...(eventListeners.get(channel) ?? [])]) {
      try {
        l(...args)
      } catch (e) {
        console.error(e)
      }
    }
  }

  function plain(frame: unknown): void {
    try {
      socket?.send(JSON.stringify(frame))
    } catch {
      dropSocket()
    }
  }

  function sealed(message: unknown): boolean {
    if (!session || stage !== 'session') return false
    try {
      socket?.send(JSON.stringify({ t: 's', c: session.seal(message) }))
      return true
    } catch {
      dropSocket()
      return false
    }
  }

  function failCalls(why: string): void {
    for (const [, c] of calls) {
      c.cancel()
      c.reject(new Error(why))
    }
    calls.clear()
  }

  // Refused for good (until a new QR code): no more tries.
  function refuse(code: string, forget: boolean): void {
    if (forget) {
      stored = null
      deps.store.set(null)
    }
    offer = null
    cancelRetry?.()
    cancelRetry = null
    clearSessionTimers()
    setStatus({ kind: 'refused', why: WHY[code] ?? WHY.refused })
    const s = socket
    socket = null
    stage = null
    session = null
    failCalls(WHY[code] ?? WHY.refused)
    try {
      s?.close()
    } catch {
      /* gone */
    }
  }

  function dropSocket(): void {
    const s = socket
    socket = null
    if (s) s.onclose = null // handled once, here (a socket may say it closed while being closed)
    try {
      s?.close()
    } catch {
      /* gone */
    }
    onClosed(s)
  }

  function clearSessionTimers(): void {
    cancelPing?.()
    cancelPing = null
    cancelPong?.()
    cancelPong = null
    cancelHello?.()
    cancelHello = null
  }

  function onClosed(s: SocketLike | null): void {
    if (s && socket && s !== socket) return // an old socket
    socket = null
    session = null
    clearSessionTimers()
    const was = stage
    stage = null
    failCalls(WHY.lost)
    if (stopped || status.kind === 'refused') return
    // Closed while waiting for approval: that code is used up.
    if (was === 'pair' && offer && !stored) return refuse('interrupted', false)
    if (!stored && !offer) return setStatus({ kind: 'unpaired' })
    if (status.kind !== 'offline') setStatus({ kind: 'offline', why: WHY.lost })
    const wait = RETRY_MS[Math.min(retries, RETRY_MS.length - 1)]
    retries++
    cancelRetry?.()
    cancelRetry = timer(() => {
      cancelRetry = null
      open()
    }, wait)
  }

  function open(): void {
    if (stopped || socket) return
    if (!stored && !offer) return setStatus({ kind: 'unpaired' })
    if (offer && offer.exp < now()) return refuse('expired', false)
    if (status.kind !== 'offline') setStatus({ kind: 'connecting' })
    let s: SocketLike
    try {
      s = deps.connect()
    } catch {
      return onClosed(null)
    }
    socket = s
    s.onopen = () => {
      if (socket !== s) return
      if (offer) sendPair()
      else sendHello()
    }
    s.onmessage = (ev) => {
      if (socket === s) onFrame(typeof ev.data === 'string' ? ev.data : '')
    }
    s.onclose = () => onClosed(s)
    s.onerror = () => {
      /* onclose follows */
    }
  }

  function sendPair(): void {
    if (!offer) return
    const desktopPk = publicKeyOf(offer.pk)!
    pairKeys = newKeyPair()
    stage = 'pair'
    plain({ t: 'pair', v: REMOTE_PROTOCOL, pid: offer.pid, dpk: toB64(pairKeys.publicKey), ...sealTo({ s: offer.s, name: deps.deviceName }, desktopPk, pairKeys.secretKey) })
    setStatus({ kind: 'waiting', code: checkCode(desktopPk, pairKeys.publicKey) })
  }

  function sendHello(): void {
    if (!stored) return
    const desktopPk = publicKeyOf(stored.desktopPk)!
    const mine = keyPairFromSecret(fromB64(stored.sk, 64)!)
    ephemeral = newKeyPair()
    stage = 'hello'
    plain({ t: 'hello', v: REMOTE_PROTOCOL, dpk: stored.pk, ...sealTo({ epk: toB64(ephemeral.publicKey) }, desktopPk, mine.secretKey) })
    cancelHello?.()
    const s = socket
    cancelHello = timer(() => {
      cancelHello = null
      if (stage === 'hello' && socket === s) dropSocket()
    }, HELLO_WAIT_MS)
  }

  function onFrame(text: string): void {
    const f = parseWire(text)
    if (!f) return dropSocket()
    if (f.t === 'error') return onError(String(f.code))
    if (stage === 'session') return onSessionFrame(f)
    if (f.t === 'pending' && stage === 'pair') return
    if (f.t === 'paired' && stage === 'pair' && offer && pairKeys) {
      const desktopPk = publicKeyOf(offer.pk)!
      const v = openFrom(f as { n?: unknown; c?: unknown }, desktopPk, pairKeys.secretKey) as { id?: unknown; name?: unknown; scope?: unknown } | null
      if (!v || typeof v.id !== 'string' || typeof v.name !== 'string' || !isScope(v.scope)) return dropSocket()
      stored = { v: 1, desktopPk: offer.pk, pk: toB64(pairKeys.publicKey), sk: toB64(pairKeys.secretKey), id: v.id, name: v.name, scope: v.scope }
      deps.store.set(JSON.stringify(stored))
      offer = null
      pairKeys = null
      stage = 'paired'
      return sendHello()
    }
    if (f.t === 'welcome' && stage === 'hello' && stored && ephemeral) {
      const desktopPk = publicKeyOf(stored.desktopPk)!
      const mine = keyPairFromSecret(fromB64(stored.sk, 64)!)
      const v = openFrom(f as { n?: unknown; c?: unknown }, desktopPk, mine.secretKey) as { epk?: unknown; id?: unknown; name?: unknown; scope?: unknown } | null
      const theirs = publicKeyOf(v?.epk)
      if (!v || !theirs || typeof v.id !== 'string' || typeof v.name !== 'string' || !isScope(v.scope)) return dropSocket()
      session = createSession(sessionKey(theirs, ephemeral.secretKey), 'device')
      cancelHello?.()
      cancelHello = null
      ephemeral.secretKey.fill(0)
      ephemeral = null
      stage = 'session'
      retries = 0
      // The desktop's word on name and scope wins (you may have changed them there).
      if (v.name !== stored.name || v.scope !== stored.scope) {
        stored = { ...stored, name: v.name, scope: v.scope }
        deps.store.set(JSON.stringify(stored))
      }
      schedulePing()
      return setStatus({ kind: 'ready', id: v.id, name: v.name, scope: v.scope })
    }
    dropSocket()
  }

  function onError(code: string): void {
    if (code === 'revoked' || code === 'unknown-device') return refuse(code, true)
    if (stage === 'pair' && (code === 'expired' || code === 'locked' || code === 'refused')) return refuse(code, false)
    if (code === 'version') return refuse('version', false)
    if (code === 'busy') setStatus({ kind: 'offline', why: WHY.busy })
    if (code === 'pc-offline') setStatus(pcOffStatus())
    dropSocket()
  }

  function onSessionFrame(f: Record<string, unknown>): void {
    if (f.t !== 's' || !session) return dropSocket()
    cancelPong?.() // anything from the PC shows the connection is alive
    cancelPong = null
    const m = session.open(f.c) as { k?: unknown; id?: unknown; ok?: unknown; v?: unknown; e?: unknown; ch?: unknown; a?: unknown; why?: unknown } | null
    if (!m || typeof m !== 'object') return dropSocket()
    if (m.k === 'reply' && typeof m.id === 'number') {
      const c = calls.get(m.id)
      if (!c) return
      calls.delete(m.id)
      c.cancel()
      if (m.ok === true) c.resolve(m.v)
      else c.reject(new Error(typeof m.e === 'string' ? m.e : 'Something went wrong.'))
      return
    }
    if (m.k === 'event' && typeof m.ch === 'string' && Array.isArray(m.a)) return emit(m.ch, m.a)
    if (m.k === 'bye') {
      if (m.why === 'revoked') return refuse('revoked', true)
      setStatus({ kind: 'offline', why: m.why === 'off' ? WHY.off : WHY.lost })
      return dropSocket()
    }
  }

  // A ping the PC must answer within PONG_WAIT_MS, or the connection is taken as dead and dialled again.
  function sendPing(): void {
    if (stage !== 'session' || !sealed({ k: 'ping' })) return
    if (cancelPong) return // one already waiting
    cancelPong = timer(() => {
      cancelPong = null
      if (stage === 'session') dropSocket()
    }, PONG_WAIT_MS)
  }

  function schedulePing(): void {
    cancelPing?.()
    cancelPing = timer(() => {
      cancelPing = null
      if (stage !== 'session') return
      sendPing()
      schedulePing()
    }, PING_MS)
  }

  // Try again now (the Try again button, the network coming back, the page shown again): connected, a
  // quick ping checks the connection is really alive; otherwise any wait is skipped and it dials at once.
  function retryNow(): void {
    if (stopped || status.kind === 'refused' || status.kind === 'unpaired' || status.kind === 'waiting') return
    if (stage === 'session') return sendPing()
    if (stage === 'pair' || stage === 'paired' || stage === 'hello') return // a handshake is under way
    cancelRetry?.()
    cancelRetry = null
    retries = 0
    const s = socket
    if (s) {
      // A socket that never got through (it may never close by itself after a network change).
      socket = null
      s.onopen = s.onmessage = s.onclose = null
      try {
        s.close()
      } catch {
        /* gone */
      }
    }
    setStatus({ kind: 'connecting' })
    open()
  }

  function whenReady(): Promise<void> {
    if (status.kind === 'refused' || status.kind === 'unpaired' || stopped) return Promise.reject(new Error(status.kind === 'refused' ? status.why : 'Not connected to Evani.App.'))
    if (status.kind === 'ready') return Promise.resolve()
    return new Promise((resolve, reject) => {
      const done = (why?: string) => {
        readyWaiters.delete(done)
        cancel()
        if (why) reject(new Error(why))
        else resolve()
      }
      const cancel = timer(() => done('Not connected to Evani.App.'), READY_WAIT_MS)
      readyWaiters.add(done)
    })
  }

  function stop(): void {
    stopped = true
    generation++
    for (const done of readyWaiters) done('Not connected to Evani.App.')
    cancelReach?.()
    cancelReach = null
    cancelRetry?.()
    cancelRetry = null
    const s = socket
    socket = null
    try {
      s?.close()
    } catch {
      /* gone */
    }
    onClosed(s)
  }

  return {
    start(): void {
      stopped = false
      open()
    },

    stop,

    retryNow,

    status: (): ClientStatus => status,

    onStatus(cb: (s: ClientStatus) => void): () => void {
      statusListeners.add(cb)
      return () => statusListeners.delete(cb)
    },

    // One call on the desktop's list (remoteApiCore.ts); waits a little for the connection, and for a free
    // place when MAX_CALLS_IN_FLIGHT are already out (each ends with its answer, a timeout or a lost connection).
    async call(method: string, args: unknown[] = []): Promise<unknown> {
      unanswered++
      try {
        return await callNow(method, args)
      } finally {
        unanswered--
      }
    },

    // How many calls are still on their way (the page's silent reload waits for none: silentReload.ts).
    inFlight: (): number => unanswered,

    // A live event from the desktop (the window's channel names), or 'remote:ready' on each (re)connection.
    on(channel: string, cb: (...args: unknown[]) => void): () => void {
      let set = eventListeners.get(channel)
      if (!set) eventListeners.set(channel, (set = new Set()))
      set.add(cb)
      return () => {
        set!.delete(cb)
      }
    },

    // Forget this desktop (the phone's own "Unpair"; Revoke in Evani.App is the real cut-off).
    forget(): void {
      stored = null
      deps.store.set(null)
      stop()
      setStatus({ kind: 'unpaired' })
    }
  }

  async function callNow(method: string, args: unknown[]): Promise<unknown> {
    const started = generation
    await whenReady()
    await takePlace()
    try {
      if (started !== generation) throw new Error('Not connected to Evani.App.')
      await whenReady() // the connection may have dropped while it waited
      if (started !== generation) throw new Error('Not connected to Evani.App.')
      const id = nextId++
      return await new Promise((resolve, reject) => {
        const cancel = timer(() => {
          calls.delete(id)
          reject(new Error('Evani.App didn’t answer in time.'))
        }, CALL_TIMEOUT_MS)
        calls.set(id, { resolve, reject, cancel })
        if (!sealed({ k: 'call', id, m: method, a: args })) {
          calls.delete(id)
          cancel()
          reject(new Error('Not connected to Evani.App.'))
        }
      })
    } finally {
      freePlace()
    }
  }
}

export type RemoteClient = ReturnType<typeof createRemoteClient>
