// Evani.Collaborate's meeting point on Evani's relay (its "peer" role, relay/server.mjs): the small
// HTTP calls that let two Evani.Apps find each other over the internet. Nothing here carries a file, a
// chat line, a workspace name or a person's name:
//   invites    an invite code's id (a hash) -> a box sealed with a key from the code (core/invite.ts):
//              the relay can't open it; it keeps it 10 minutes at most, for a few fetches, and the
//              host withdraws it once used (with a secret only the host knows)
//   addresses  an iroh endpoint id -> where it can be reached now (relay, direct addresses), signed by
//              the endpoint's own key AND by the person's Collaborate key: the relay checks both, and so
//              does whoever looks it up (it must be the person they expect), so nobody can say where
//              someone else is
// The relay sees which endpoints are online and their network addresses, as any relay does.
// tests/collabRelayPeer.test.mjs.

import crypto from 'node:crypto'
import { verifyText } from '../core/identity'
import { fromB64 } from '../../../shared/remoteProtocol'
import { isNetAddr, type NetAddr } from '../net/irohHostCore'
import nacl from 'tweetnacl'

export const ANNOUNCE_TTL_MS = 30 * 60_000

// The exact text both keys sign for an address record (relay/server.mjs builds the same).
export const announceText = (key: string, a: NetAddr, ts: number): string => `evani-collab announce v2\n${a.node}\n${key}\n${a.relay ?? ''}\n${a.direct.join(',')}\n${ts}`

export interface AddressRecord {
  v: 2
  key: string // the person's Collaborate key (base64url)
  addr: NetAddr // addr.node is the endpoint id (hex Ed25519 public key)
  ts: number
  sig: string // by key
  nsig: string // by the endpoint's own key
}

export interface Rendezvous {
  putInvite(id: string, box: string, exp: number): Promise<void>
  getInvite(id: string): Promise<{ box: string; exp: number } | null>
  dropInvite(id: string): Promise<void>
  announce(rec: AddressRecord): Promise<void>
  locate(node: string): Promise<AddressRecord | null>
}

const ID_RE = /^[0-9a-f]{16,64}$/
const HEX64 = /^[0-9a-f]{64}$/
const enc = new TextEncoder()

// Is this record really that endpoint's and that person's own word (not stale, not someone else's)?
export function checkRecord(rec: unknown, expect: { node: string; key?: string }, now = Date.now()): rec is AddressRecord {
  const r = rec as AddressRecord
  if (!r || typeof r !== 'object' || r.v !== 2 || typeof r.key !== 'string' || !isNetAddr(r.addr) || r.addr.node !== expect.node) return false
  if (expect.key && r.key !== expect.key) return false
  if (typeof r.ts !== 'number' || Math.abs(now - r.ts) > ANNOUNCE_TTL_MS + 5 * 60_000) return false
  const text = announceText(r.key, r.addr, r.ts)
  const nsig = fromB64(r.nsig, 128)
  if (!nsig || nsig.length !== 64 || !nacl.sign.detached.verify(enc.encode(text), nsig, Buffer.from(r.addr.node, 'hex'))) return false
  return verifyText(text, r.sig, r.key)
}

export function createRendezvous(o: { base: string; fetch?: typeof fetch; timeoutMs?: number }): Rendezvous {
  const base = o.base.replace(/\/+$/, '')
  const f = o.fetch ?? fetch
  const secrets = new Map<string, string>() // invite id -> the secret that withdraws it (in memory only)
  async function call(method: 'GET' | 'POST', p: string, body?: unknown): Promise<{ status: number; json: any }> {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), o.timeoutMs ?? 10_000)
    try {
      const res = await f(`${base}${p}`, {
        method,
        signal: ctl.signal,
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined
      })
      const text = await res.text()
      let json: any = null
      try {
        json = text ? JSON.parse(text) : null
      } catch {
        json = null
      }
      return { status: res.status, json }
    } finally {
      clearTimeout(timer)
    }
  }
  const must = (r: { status: number; json: any }, what: string) => {
    if (r.status >= 200 && r.status < 300) return
    throw new Error(r.status === 429 ? 'Evani’s relay is busy: try again in a minute.' : `Evani’s relay refused ${what} (${r.json?.error ?? r.status}).`)
  }
  return {
    async putInvite(id, box, exp) {
      if (!ID_RE.test(id)) throw new Error('bad id')
      const secret = crypto.randomBytes(24).toString('base64url')
      secrets.set(id, secret)
      must(await call('POST', '/peer/invite', { v: 1, id, box, exp, tok: crypto.createHash('sha256').update(secret).digest('hex') }), 'the invite')
    },
    async getInvite(id) {
      if (!ID_RE.test(id)) return null
      const r = await call('GET', `/peer/invite/${id}`)
      if (r.status === 404) return null
      must(r, 'the code')
      return r.json && typeof r.json.box === 'string' && typeof r.json.exp === 'number' ? { box: r.json.box, exp: r.json.exp } : null
    },
    async dropInvite(id) {
      const secret = secrets.get(id)
      if (!secret) return
      secrets.delete(id)
      await call('POST', '/peer/uninvite', { id, secret }).catch(() => {})
    },
    async announce(rec) {
      must(await call('POST', '/peer/announce', rec), 'this PC’s address')
    },
    async locate(node) {
      if (!HEX64.test(node)) return null
      const r = await call('GET', `/peer/locate/${node}`)
      if (r.status === 404) return null
      must(r, 'the lookup')
      return checkRecord(r.json, { node }) ? (r.json as AddressRecord) : null
    }
  }
}
