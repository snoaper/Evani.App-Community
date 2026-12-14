// The website's "Open in Evani.App" on this side (evani://account/signin, shared/evaniLink.ts):
// a card that asks before anything happens (EvaniLinkAsk.tsx). Electron-free, so tests run it.
//
//   - offer(link): a link arrived. Not signed in: "Sign in to Evani.App as @handle?".
//     Already signed in as that account: says so. Signed in as another account: says how
//     to switch, and never signs in over it.
//   - The one-time code stays here, in the main process: view() gives the window only the
//     handle and the state, and nothing is logged.
//   - answer(id, true) on the "ask" card swaps the code (client.exchangeAppLink). A card left
//     alone runs out with the code (5 minutes).

import type { EvaniLinkAsk } from '../shared/evaniPlatform'

export interface AccountLinkClient {
  localStatus(): Promise<{ signedIn: boolean; handle?: string }>
  exchangeAppLink(code: string, handle: string): Promise<void>
}

export interface AccountLinkDeskDeps {
  client: () => AccountLinkClient
  now: () => number
  newId: () => string
  changed: () => void // tell the window to ask for view() again
  ttlMs?: number
}

export const ACCOUNT_LINK_CARD_MS = 5 * 60_000

interface Offer {
  id: string
  code: string
  handle: string
  state: EvaniLinkAsk['state']
  signedInAs?: string
  error?: string
  until: number
}

const plain = (e: unknown): string => {
  const m = e instanceof Error && e.message ? e.message : 'Something went wrong.'
  return m.replace(/ev[ar]1\.[A-Za-z0-9_.-]+/g, '…').slice(0, 300)
}

export function createAccountLinkDesk(d: AccountLinkDeskDeps) {
  let offer: Offer | null = null
  const ttl = d.ttlMs ?? ACCOUNT_LINK_CARD_MS

  const live = (): Offer | null => {
    if (offer && offer.until <= d.now()) {
      offer = null
      d.changed()
    }
    return offer
  }

  const view = (): EvaniLinkAsk | null => {
    const o = live()
    if (!o) return null
    return { id: o.id, handle: o.handle, state: o.state, ...(o.signedInAs ? { signedInAs: o.signedInAs } : {}), ...(o.error ? { error: o.error } : {}) }
  }

  return {
    async offer(link: { code: string; handle: string }): Promise<void> {
      let s: { signedIn: boolean; handle?: string } = { signedIn: false }
      try {
        s = await d.client().localStatus()
      } catch {
        s = { signedIn: false }
      }
      const state: EvaniLinkAsk['state'] = !s.signedIn ? 'ask' : s.handle === link.handle ? 'already' : 'other'
      offer = { id: d.newId(), code: link.code, handle: link.handle, state, ...(s.signedIn && s.handle ? { signedInAs: s.handle } : {}), until: d.now() + ttl }
      d.changed()
    },

    view,

    // yes on "ask": sign in. Anything else closes the card.
    async answer(id: unknown, yes: unknown): Promise<EvaniLinkAsk | null> {
      const o = live()
      if (!o || o.id !== id) return null
      if (yes !== true || (o.state !== 'ask' && o.state !== 'failed')) {
        offer = null
        d.changed()
        return null
      }
      if (o.state === 'failed') {
        // A failed code is spent on the server: only closing is left.
        offer = null
        d.changed()
        return null
      }
      o.state = 'working'
      d.changed()
      try {
        await d.client().exchangeAppLink(o.code, o.handle)
        if (offer === o) offer = null
      } catch (e) {
        if (offer === o) {
          o.state = 'failed'
          o.error = plain(e)
          o.code = ''
        }
      }
      d.changed()
      return view()
    }
  }
}

export type AccountLinkDesk = ReturnType<typeof createAccountLinkDesk>
