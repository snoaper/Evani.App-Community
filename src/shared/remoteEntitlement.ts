// Evani Remote (docs/remote.md): one gate for every way in (pairing, the
// Settings switch, the phone page). Pure: the main process passes in what it knows.
//
// Evani Remote is part of Premium (src/shared/entitlement.ts), with Email and desktop
// app control: `subscribed` is Premium's answer (src/main/remote.ts remoteSubscription ->
// entitlement.ts isPremium). The way in is Evani's own end-to-end encrypted relay (relay/).
// A headless, unpackaged test copy can open it with EVANI_REMOTE_TEST_ENTITLED=1 so the
// checks can exercise it; never a real window, and never an installed copy.

export interface RemoteEntitlementInput {
  subscribed: boolean // Premium is on (entitlement.ts isPremium)
  testFlag?: string // process.env.EVANI_REMOTE_TEST_ENTITLED
  headless: boolean // VIBEDECK_HEADLESS=1 or --smoke-test
  packaged: boolean // app.isPackaged
}

export type RemoteEntitlement = { on: true; why: 'subscribed' | 'test' } | { on: false; why: 'not-subscribed' }

export function remoteEntitlement(input: RemoteEntitlementInput): RemoteEntitlement {
  if (input.subscribed === true) return { on: true, why: 'subscribed' }
  if (input.testFlag === '1' && input.headless === true && input.packaged === false) return { on: true, why: 'test' }
  return { on: false, why: 'not-subscribed' }
}
