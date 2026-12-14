// A sealed link between two Evani.Collaborate PCs, over any transport (transport.ts).
//
// Handshake (two messages, then everything is sealed):
//   dialer   → hello    { key, name, account, eph, ts, purpose, invite?/workspace?, proof?, sig }
//   acceptor → welcome  { key, name, account, eph, ts, proof?, sig over it and the dialer's eph }
//            or refused { why }
// Both sides sign with their long-term Ed25519 key, so each knows exactly whose key is on the other
// end. When joining with an invite code, both also prove they know the code (an HMAC over the
// handshake: core/invite.ts), so neither side can be impersonated by someone who only read the
// address book. The two fresh X25519 keys give the session key (nacl.box.before), and every frame
// after that is sealed with it, a direction byte and a counter as the nonce (src/shared/remoteProtocol.ts,
// the same code Evani Remote uses): a frame replayed, dropped, reordered or changed ends the link.
// tests/collabCore.test.mjs.

import nacl from 'tweetnacl'
import { createSession, fromB64, sessionKey, toB64 } from '../../../shared/remoteProtocol'
import { isPublicKey, signObject, verifyObject, type CollabIdentity } from '../core/identity'
import { inviteProof, sameProof } from '../core/invite'
import type { CollabConnection, LinkPath } from './transport'

export interface Me {
  identity: CollabIdentity
  name: string
  account: string
}

export interface PeerInfo {
  key: string
  name: string
  account: string
}

export interface Hello {
  t: 'hello'
  v: 1
  key: string
  name: string
  account: string
  eph: string
  ts: number
  purpose: 'join' | 'member'
  invite?: string
  workspace?: string
  proof?: string
  sig?: string
}

export interface SealedLink {
  peer: PeerInfo
  send(msg: object): void
  onMessage(cb: (msg: any) => void): void
  onClose(cb: () => void): void
  close(): void
  // How the link runs: 'local' (on this PC), 'direct' or 'relay' (iroh), 'unknown'.
  path(): LinkPath
  onPath(cb: (p: LinkPath) => void): void
}

const HELLO = 'evani-collab hello v1'
const WELCOME = 'evani-collab welcome v1'
const SKEW_MS = 5 * 60_000
const HANDSHAKE_MS = 10_000

const cleanName = (v: unknown) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, '').trim().slice(0, 80) : '')

// The first message of a connection, and anything that comes right after it (kept for the session).
function firstMessage(conn: CollabConnection, ms: number): { first: Promise<any>; backlog: string[] } {
  const backlog: string[] = []
  const first = new Promise<any>((resolve) => {
    let done = false
    const timer = setTimeout(() => finish(null), ms)
    const finish = (v: any) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(v)
    }
    conn.onClose(() => finish(null))
    conn.onMessage((text) => {
      if (done) {
        backlog.push(text)
        return
      }
      try {
        finish(JSON.parse(text))
      } catch {
        finish(null)
      }
    })
  })
  return { first, backlog }
}

function sealed(conn: CollabConnection, key: Uint8Array, side: 'desktop' | 'device', peer: PeerInfo, backlog: string[]): SealedLink {
  const session = createSession(key, side)
  let handler: ((m: any) => void) | null = null
  const early: any[] = []
  const onText = (text: string) => {
    let frame: any
    try {
      frame = JSON.parse(text)
    } catch {
      conn.close()
      return
    }
    if (!frame || frame.t !== 's') {
      conn.close()
      return
    }
    const msg = session.open(frame.c)
    if (msg === null || typeof msg !== 'object') {
      conn.close() // one bad frame ends the link
      return
    }
    if (handler) handler(msg)
    else early.push(msg)
  }
  for (const text of backlog.splice(0)) onText(text)
  conn.onMessage(onText)
  return {
    peer,
    send: (msg) => conn.send(JSON.stringify({ t: 's', c: session.seal(msg) })),
    onMessage(cb) {
      handler = cb
      while (early.length) cb(early.shift())
    },
    onClose: (cb) => conn.onClose(cb),
    close: () => conn.close(),
    path: () => conn.path?.() ?? 'unknown',
    onPath: (cb) => conn.onPath?.(cb)
  }
}

export type DialResult = { ok: true; link: SealedLink } | { ok: false; why: string }

// purpose: joining with a code (its id and the key derived from it), or reconnecting as a member.
export async function dialSession(conn: CollabConnection, me: Me, purpose: { kind: 'join'; inviteId: string; inviteKey: string } | { kind: 'member'; workspace: string }, expectKey?: string): Promise<DialResult> {
  const eph = nacl.box.keyPair()
  const hello: Hello = {
    t: 'hello',
    v: 1,
    key: me.identity.publicKey,
    name: me.name,
    account: me.account,
    eph: toB64(eph.publicKey),
    ts: Date.now(),
    purpose: purpose.kind,
    ...(purpose.kind === 'join' ? { invite: purpose.inviteId } : { workspace: purpose.workspace })
  }
  if (purpose.kind === 'join') hello.proof = inviteProof(purpose.inviteKey, 'join', `${hello.key}|${hello.eph}|${hello.ts}`)
  hello.sig = signObject(HELLO, { ...hello, sig: undefined }, me.identity.secretKey)
  const reply = firstMessage(conn, HANDSHAKE_MS)
  conn.send(JSON.stringify(hello))
  const w = await reply.first
  const fail = (why: string): DialResult => {
    conn.close()
    return { ok: false, why }
  }
  if (!w || typeof w !== 'object') return fail('The other Evani.App didn’t answer.')
  if (w.t === 'refused') return fail(typeof w.why === 'string' ? w.why.slice(0, 300) : 'The other Evani.App refused.')
  if (w.t !== 'welcome' || w.v !== 1 || !isPublicKey(w.key) || typeof w.eph !== 'string') return fail('The other Evani.App answered something unexpected.')
  if (expectKey && w.key !== expectKey) return fail('A different Evani key answered than the one expected. Nothing was shared.')
  const { sig, ...signedPart } = w
  if (!verifyObject(WELCOME, { ...signedPart, dialerEph: hello.eph }, sig, w.key)) return fail('The answer wasn’t signed by its key. Nothing was shared.')
  if (purpose.kind === 'join' && !sameProof(w.proof, inviteProof(purpose.inviteKey, 'host', `${w.key}|${w.eph}|${hello.eph}`))) return fail('The other side couldn’t prove it made this code. Nothing was shared.')
  const theirEph = fromB64(w.eph, 64)
  if (!theirEph || theirEph.length !== nacl.box.publicKeyLength) return fail('The answer had a bad key.')
  return { ok: true, link: sealed(conn, sessionKey(theirEph, eph.secretKey), 'device', { key: w.key, name: cleanName(w.name), account: cleanName(w.account) }, reply.backlog) }
}

export type AcceptDecision = { ok: true; inviteKey?: string } | { ok: false; why: string }

// The acceptor's side. decide: is this hello welcome (a valid invite, or a current member)?
export async function acceptSession(conn: CollabConnection, me: Me, decide: (hello: Hello) => AcceptDecision | Promise<AcceptDecision>): Promise<SealedLink | null> {
  const reader = firstMessage(conn, HANDSHAKE_MS)
  const h = (await reader.first) as Hello | null
  const refuse = (why: string) => {
    conn.send(JSON.stringify({ t: 'refused', why }))
    conn.close()
    return null
  }
  if (!h || h.t !== 'hello' || h.v !== 1 || !isPublicKey(h.key) || typeof h.eph !== 'string' || typeof h.ts !== 'number') return refuse('That isn’t an Evani.Collaborate hello.')
  if (Math.abs(Date.now() - h.ts) > SKEW_MS) return refuse('The two PCs’ clocks are too far apart.')
  if (!verifyObject(HELLO, { ...h, sig: undefined }, h.sig, h.key)) return refuse('The hello wasn’t signed by its key.')
  if (h.key === me.identity.publicKey) return refuse('That is this PC’s own key.')
  const decision = await decide(h)
  if (!decision.ok) return refuse(decision.why)
  const theirEph = fromB64(h.eph, 64)
  if (!theirEph || theirEph.length !== nacl.box.publicKeyLength) return refuse('The hello had a bad key.')
  const eph = nacl.box.keyPair()
  const welcome: Record<string, unknown> = { t: 'welcome', v: 1, key: me.identity.publicKey, name: me.name, account: me.account, eph: toB64(eph.publicKey), ts: Date.now() }
  if (h.purpose === 'join' && decision.inviteKey) welcome.proof = inviteProof(decision.inviteKey, 'host', `${welcome.key}|${welcome.eph}|${h.eph}`)
  welcome.sig = signObject(WELCOME, { ...welcome, dialerEph: h.eph }, me.identity.secretKey)
  conn.send(JSON.stringify(welcome))
  return sealed(conn, sessionKey(theirEph, eph.secretKey), 'desktop', { key: h.key, name: cleanName(h.name), account: cleanName(h.account) }, reader.backlog)
}
