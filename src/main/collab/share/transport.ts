// How Evani.Collaborate's PCs reach each other: an interface, so the rest of the sharing code never
// knows which network is under it.
//   loopback.ts      Evani.App copies on this PC, over 127.0.0.1 only, finding each other through a
//                    rendezvous folder (no internet at all). Kept for tests and for a PC with no iroh.
//   irohTransport.ts the internet (stage 2): iroh (n0-computer, MIT OR Apache-2.0) in a helper process
//                    of its own; peers dialled by key, direct path first, Evani's relay as the fallback
//                    and the blind meeting point (the relay's "peer" role: relay/server.mjs).
// The session on top (session.ts) seals every frame end to end between the two people's keys either way.

import { isNetAddr, type NetAddr, type NetPath } from '../net/irohHostCore'

export type PeerAddress = { transport: 'loopback'; port: number } | ({ transport: 'iroh' } & NetAddr)

export const isPeerAddress = (v: unknown): v is PeerAddress => {
  const a = v as PeerAddress
  if (!a || typeof a !== 'object') return false
  if (a.transport === 'loopback') return Number.isInteger(a.port) && a.port > 0 && a.port < 65536
  if (a.transport === 'iroh') return isNetAddr({ node: a.node, relay: a.relay, direct: a.direct })
  return false
}

// What an invite code points at in the address book (keyed by the code's id, never the code). The
// address book only ever holds it sealed with a key that comes from the code (core/invite.ts
// inviteBoxKey), so neither the rendezvous folder nor Evani's relay can read the workspace's name or
// whose it is.
export interface InviteOffer {
  v: 1
  host: string // the host's public key
  workspace: string // its name, shown before joining
  ws?: string // its id: someone coming back checks the code is for the workspace they left (older hosts leave it out)
  address: PeerAddress
  expiresAt: number
}

export type LinkPath = 'local' | NetPath // loopback, or iroh's direct / relay path

export interface CollabConnection {
  send(text: string): void
  onMessage(cb: (text: string) => void): void
  onClose(cb: () => void): void
  close(): void
  path?(): LinkPath
  onPath?(cb: (p: LinkPath) => void): void
}

// What the tab says about the connection itself (not about any one person).
export interface TransportStatus {
  kind: 'loopback' | 'iroh'
  state: 'starting' | 'ready' | 'failed' | 'stopped'
  relay: 'connected' | 'unreachable' | 'off'
  why?: string
}

// The key's own signature on a record about it (an announced address): the rendezvous checks it, so
// nobody else can say where a key is.
export interface KeySigner {
  key: string // the Collaborate public key (base64url)
  sign(text: string): string
}

export interface CollabTransport {
  readonly kind: 'loopback' | 'iroh'
  start(onIncoming: (c: CollabConnection) => void): Promise<PeerAddress>
  dial(address: PeerAddress): Promise<CollabConnection>
  publishInvite(inviteId: string, offer: InviteOffer, boxKey: Uint8Array): Promise<void>
  findInvite(inviteId: string, boxKey: Uint8Array): Promise<InviteOffer | null>
  withdrawInvite(inviteId: string): Promise<void>
  // Where this PC can be reached now, signed by its key (so members find the host again after a
  // restart or a move), and the lookup: the person's key, and where they were last reached.
  announce(address: PeerAddress, signer: KeySigner): Promise<void>
  locate(key: string, last: PeerAddress | null): Promise<PeerAddress | null>
  status(): TransportStatus
  onStatus?(cb: (s: TransportStatus) => void): void
  stop(): Promise<void>
}

export const MAX_FRAME_BYTES = 80 * 1024 * 1024 // a 50 MB file in base64, sealed, with room to spare
